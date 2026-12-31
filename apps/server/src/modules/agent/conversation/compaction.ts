// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { lstatSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { setTimeout as pause } from 'node:timers/promises';

import { compactionFileStamp } from '@agenetes/agenetes';

import { resolveDirectChildPath, safeJoin } from '../../../utils/fs.js';
import { getLogger } from '../../../utils/logger.js';
import { withCanvasMutex } from '../../canvas/write-coordinator.js';
import {
  getStructuredStore,
  getArchiveStore,
  verifyArchiveDirectories,
} from '../../storage/index.js';
import { WorkerLane } from '../../web/worker-lane.js';
import { canvasAcpNamespace } from '../../workspace/paths.js';
import { withSoleWriter } from '../../workspace/writer-guard.js';
import { getWorkspaceDirectory, getWorkspaceKey } from '../../workspace.js';
import {
  compactIdleFile,
  conversationEventLogStore,
} from '../agenetes/conversation-stores.js';
import { InboxStore } from '../inbox-store.js';
import { preserveRecentConversationBeforeHistoryDelete } from '../recent-conversation.js';
import { isConversationBusy } from '../turn-lease.js';

import type { Inspection, Inspected } from './compaction.worker.js';
import type { ArchiveTarget } from '../../storage/index.js';
import type { HistoryResult } from '@huabu/shared';

const log = getLogger('conversation-compaction');
const lane = new WorkerLane<Inspection, Inspected | null>(
  'compaction.worker',
  new URL('./compaction.worker.ts', import.meta.url),
  1,
);
const inbox = new InboxStore();
type Policy = { preview?: boolean; before?: number } & (
  | { mode: 'delete'; confirmed: true }
  | { mode: 'archive'; target: Omit<ArchiveTarget, 'canvasId'> }
);

function directory(root: string) {
  const dir = safeJoin(root, 'chat_v2');
  return lstatSync(root, { throwIfNoEntry: false })?.isDirectory() &&
    lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()
    ? dir
    : undefined;
}

async function compactSpace(
  canvasId: string,
  workspace: string,
  signal: AbortSignal,
  policy: Policy,
  result: HistoryResult,
) {
  const namespace = canvasAcpNamespace(canvasId);
  const root = namespace.storage?.root;
  if (!root) return;
  const dir = directory(root);
  if (!dir) return;
  const database = safeJoin(dir, 'turns.sqlite');
  const entries = await readdir(dir, { withFileTypes: true });
  const hasDatabase = entries.some(
    (entry) => entry.name === 'turns.sqlite' && entry.isFile(),
  );
  for (const entry of entries) {
    if (signal.aborted || workspace !== getWorkspaceKey()) return;
    const match = /^([a-zA-Z0-9_-]+)\.events\.jsonl$/.exec(entry.name);
    if (!entry.isFile() || !match?.[1]) continue;
    const threadId = match[1];
    result.skipped++;
    if (!hasDatabase) continue;
    const idle = () =>
      !signal.aborted &&
      workspace === getWorkspaceKey() &&
      !isConversationBusy(threadId, namespace) &&
      canvasAcpNamespace(canvasId).storage?.root === root &&
      directory(root) === dir;
    try {
      if (
        !idle() ||
        (await inbox.hasExecutionState(canvasId, threadId)) ||
        !idle() ||
        !withSoleWriter(canvasId, () => true)
      )
        continue;
      const file = resolveDirectChildPath(dir, entry.name);
      const initialStamp = compactionFileStamp(file);
      if (
        policy.before !== undefined &&
        lstatSync(file).mtimeMs > policy.before
      )
        continue;
      const sample = performance.eventLoopUtilization();
      const cancelled = new Int32Array(new SharedArrayBuffer(4));
      const cancel = () => {
        Atomics.store(cancelled, 0, 1);
        Atomics.notify(cancelled, 0);
      };
      signal.addEventListener('abort', cancel, { once: true });
      const inspected = await lane
        .run(
          {
            file,
            database,
            threadId,
            cancelled,
            stamp: initialStamp,
            archive:
              policy.mode === 'archive' && !policy.preview
                ? { ...policy.target, canvasId }
                : undefined,
          },
          300_000,
        )
        .finally(() => signal.removeEventListener('abort', cancel));
      if (
        !idle() ||
        !inspected ||
        initialStamp !== inspected.plan.fileStamp ||
        performance.eventLoopUtilization(sample).utilization > 0.8
      )
        continue;
      await withCanvasMutex(canvasId, async () => {
        if (
          !idle() ||
          (await inbox.hasExecutionState(canvasId, threadId)) ||
          !idle()
        )
          return;
        if (policy.preview) {
          if (compactionFileStamp(file) === initialStamp) {
            result.completed++;
            result.skipped--;
            result.bytes += inspected.bytes;
          }
          return;
        }
        await preserveRecentConversationBeforeHistoryDelete(
          namespace,
          threadId,
          conversationEventLogStore,
        );
        const copy = inspected.archive;
        if (
          idle() &&
          withSoleWriter(canvasId, () => {
            if (policy.mode === 'archive') {
              if (
                !copy ||
                getArchiveStore().location() !== policy.target.directory
              )
                throw new Error('Archive destination changed');
              verifyArchiveDirectories(copy.parents);
              if (compactionFileStamp(copy.dest) !== copy.stamp)
                throw new Error('Archive changed');
            }
            return compactIdleFile(namespace, threadId, inspected.plan);
          })
        ) {
          result.completed++;
          result.skipped--;
          result.bytes += inspected.bytes;
          if (copy) {
            try {
              await getArchiveStore().recordRetirement(copy);
            } catch (error) {
              result.failed++;
              log.warn(
                { kind: error instanceof Error ? error.name : 'unknown' },
                'Archive retained without expiry receipt',
              );
            }
          }
        }
      });
    } catch (error) {
      result.skipped--;
      result.failed++;
      // Worker failures may include private JSON fragments; only report the category.
      if (!signal.aborted)
        log.warn(
          { kind: error instanceof Error ? error.name : 'unknown' },
          'Conversation retained after unsuccessful compaction',
        );
    } finally {
      if (!signal.aborted) await pause(50, undefined, { signal });
    }
  }
}

export async function compactConversations(
  signal: AbortSignal,
  policy: Policy,
) {
  const result: HistoryResult = {
    at: Date.now(),
    mode: policy.mode,
    completed: 0,
    skipped: 0,
    failed: 0,
    bytes: 0,
  };
  if (
    (policy.mode !== 'archive' &&
      (policy.mode !== 'delete' || policy.confirmed !== true)) ||
    !getWorkspaceDirectory() ||
    getStructuredStore().kind !== 'disk' ||
    signal.aborted
  )
    throw new Error('Maintenance unavailable');
  const workspace = getWorkspaceKey();
  for (const canvasId of await getStructuredStore().spaces().listIds()) {
    if (signal.aborted) break;
    if (workspace !== getWorkspaceKey()) throw new Error('Workspace changed');
    try {
      await compactSpace(canvasId, workspace, signal, policy, result);
    } catch (error) {
      if (
        signal.aborted &&
        error instanceof Error &&
        error.name === 'AbortError'
      )
        break;
      result.failed++;
      if (!signal.aborted)
        log.warn(
          { err: error },
          'Skipping unavailable Space during conversation compaction',
        );
    }
  }
  return result;
}
