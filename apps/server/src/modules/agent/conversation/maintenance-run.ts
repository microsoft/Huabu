// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { compactionFileStamp } from '@agenetes/agenetes';

import { compactConversations } from './compaction.js';
import {
  sweepWorkspace,
  type SweepConversations,
} from '../../artifact/sweep/sweep.js';
import {
  ArchiveLinkError,
  getArchiveStore,
  getStructuredStore,
} from '../../storage/index.js';

import type { HistoryResult, HistorySettings } from '@huabu/shared';

const DAY = 86_400_000;

export async function runMaintenance(
  settings: HistorySettings,
  workspace: { id: string; root: string },
  conversations: SweepConversations,
  signal: AbortSignal,
  preview: boolean,
  progress: (stage: NonNullable<HistorySettings['stage']>) => void,
) {
  const { policy, mode, directory } = settings;
  if (!policy) throw new Error('Missing maintenance policy');
  const result: HistoryResult = {
    at: Date.now(),
    mode,
    preview,
    completed: 0,
    skipped: 0,
    failed: 0,
    bytes: 0,
  };
  const holdMs =
    policy.retentionDays === null ? Infinity : policy.retentionDays * DAY;
  const store = getArchiveStore();
  const target = () => {
    if (!directory) throw new Error('Archive unavailable');
    return {
      workspace: workspace.id,
      ...store.prepare(workspace.root, directory, preview || mode === 'delete'),
    };
  };
  function add(
    kind: 'attachments' | 'conversations',
    counts: NonNullable<HistoryResult['attachments']>,
  ) {
    const { completed, skipped, failed, bytes } = counts;
    result[kind] = { completed, skipped, failed, bytes };
    result.completed += completed;
    result.skipped += skipped;
    result.failed += failed;
    result.bytes += bytes;
  }
  let preparing = false;
  function failure(error: unknown) {
    result.failureReason ??=
      error instanceof ArchiveLinkError
        ? 'archiveLink'
        : preparing
          ? 'archiveDirectory'
          : 'interrupted';
    preparing = false;
  }
  // Scan references before retiring raw events, just as a preview would.
  if (policy.attachments) {
    progress('attachments');
    try {
      signal.throwIfAborted();
      preparing = true;
      const archive = target();
      preparing = false;
      const report = await sweepWorkspace(conversations, {
        signal,
        mode: preview ? 'report' : 'on',
        unusedAgeMs: policy.attachmentDays * DAY,
        holdMs,
        maintenance: { target: archive, permanent: mode === 'delete' },
      });
      const moved = mode === 'delete' ? report.deleted : report.setAside;
      add('attachments', {
        completed: moved.count,
        bytes: moved.bytes,
        failed: 0,
        skipped: report.skippedSpaces,
      });
      result.restored = report.restored;
      if (mode === 'archive') result.expired = report.deleted;
    } catch (error) {
      failure(error);
      add('attachments', { completed: 0, bytes: 0, failed: 1, skipped: 0 });
    }
  }
  if (policy.conversations) {
    progress('conversations');
    try {
      signal.throwIfAborted();
      const before = policy.conversationDays
        ? result.at - policy.conversationDays * DAY
        : undefined;
      preparing = mode === 'archive';
      const action =
        mode === 'archive'
          ? ({ mode, target: target() } as const)
          : ({ mode, confirmed: true } as const);
      preparing = false;
      add(
        'conversations',
        await compactConversations(signal, { ...action, preview, before }),
      );
      if (mode === 'archive' && policy.retentionDays !== null) {
        progress('expiry');
        result.expired ??= { count: 0, bytes: 0 };
        const archive = target();
        for (const canvasId of await getStructuredStore().spaces().listIds()) {
          signal.throwIfAborted();
          await store.expireConversations(
            { ...archive, canvasId },
            result.at - holdMs,
            preview,
            signal,
            result.expired,
            compactionFileStamp,
          );
        }
      }
    } catch (error) {
      failure(error);
      if (result.conversations) {
        result.failed++;
        result.conversations.failed++;
      } else
        add('conversations', { completed: 0, bytes: 0, failed: 1, skipped: 0 });
    }
  }
  return result;
}
