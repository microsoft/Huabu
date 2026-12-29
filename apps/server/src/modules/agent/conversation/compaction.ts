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
import { getStructuredStore } from '../../storage/index.js';
import { WorkerLane } from '../../web/worker-lane.js';
import { canvasAcpNamespace } from '../../workspace/paths.js';
import { getWorkspaceDirectory, getWorkspaceKey } from '../../workspace.js';
import {
  compactIdleFile,
  conversationEventLogStore,
} from '../agenetes/conversation-stores.js';
import { InboxStore } from '../inbox-store.js';
import { preserveRecentConversationBeforeHistoryDelete } from '../recent-conversation.js';
import { isConversationBusy } from '../turn-lease.js';
import { withSoleWriter, leaveConversationWriters } from './writer-guard.js';

import type { Inspection } from './compaction.worker.js';
import type { CompactionPlan } from '@agenetes/agenetes';
import type { FastifyInstance } from 'fastify';

const log = getLogger('conversation-compaction');
const lane = new WorkerLane<Inspection, CompactionPlan>(
  'compaction.worker',
  new URL('./compaction.worker.ts', import.meta.url),
  1,
);
const inbox = new InboxStore();
const day = 86_400_000;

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
) {
  const namespace = canvasAcpNamespace(canvasId);
  const root = namespace.storage?.root;
  if (!root) return;
  const dir = directory(root);
  if (!dir) return;
  const database = safeJoin(dir, 'turns.sqlite');
  const entries = await readdir(dir, { withFileTypes: true });
  if (!entries.some((entry) => entry.name === 'turns.sqlite' && entry.isFile()))
    return;
  for (const entry of entries) {
    if (signal.aborted || workspace !== getWorkspaceKey()) return;
    const match = /^([a-zA-Z0-9_-]+)\.events\.jsonl$/.exec(entry.name);
    if (!entry.isFile() || !match?.[1]) continue;
    const threadId = match[1];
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
        !idle()
      )
        continue;
      const file = resolveDirectChildPath(dir, entry.name);
      const initialStamp = compactionFileStamp(file);
      const sample = performance.eventLoopUtilization();
      const cancelled = new Int32Array(new SharedArrayBuffer(4));
      const cancel = () => {
        Atomics.store(cancelled, 0, 1);
        Atomics.notify(cancelled, 0);
      };
      signal.addEventListener('abort', cancel, { once: true });
      const plan = await lane
        .run({ file, database, threadId, cancelled }, 60_000)
        .finally(() => signal.removeEventListener('abort', cancel));
      if (
        !idle() ||
        initialStamp !== plan.fileStamp ||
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
        await preserveRecentConversationBeforeHistoryDelete(
          namespace,
          threadId,
          conversationEventLogStore,
        );
        if (idle())
          withSoleWriter(canvasId, () =>
            compactIdleFile(namespace, threadId, plan),
          );
      });
    } catch (error) {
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

export async function compactConversations(signal: AbortSignal) {
  if (
    !getWorkspaceDirectory() ||
    getStructuredStore().kind !== 'disk' ||
    signal.aborted
  )
    return;
  const workspace = getWorkspaceKey();
  for (const canvasId of await getStructuredStore().spaces().listIds()) {
    if (signal.aborted || workspace !== getWorkspaceKey()) return;
    try {
      await compactSpace(canvasId, workspace, signal);
    } catch (error) {
      if (!signal.aborted)
        log.warn(
          { err: error },
          'Skipping unavailable Space during conversation compaction',
        );
    }
  }
}

export function startConversationCompaction(app: FastifyInstance) {
  const stop = new AbortController();
  let running: Promise<void> | undefined;
  let first: NodeJS.Timeout | undefined;
  let daily: NodeJS.Timeout | undefined;
  function run() {
    if (running || stop.signal.aborted) return;
    running = compactConversations(stop.signal)
      .catch((error: unknown) => {
        if (!stop.signal.aborted)
          log.warn({ err: error }, 'Conversation compaction failed');
      })
      .finally(() => {
        running = undefined;
      });
  }
  app.addHook('onReady', async () => {
    first = setTimeout(run, 120_000).unref();
    daily = setInterval(run, day).unref();
  });
  app.addHook('preClose', async () => {
    clearTimeout(first);
    clearInterval(daily);
    stop.abort();
    await running;
  });
  app.addHook('onClose', async () => leaveConversationWriters());
}
