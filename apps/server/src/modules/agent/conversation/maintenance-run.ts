// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { compactionFileStamp } from '@agenetes/agenetes';

import { compactConversations } from './compaction.js';
import {
  emptySweepReport,
  sweepWorkspace,
  type SweepConversations,
} from '../../artifact/sweep/sweep.js';
import {
  ArchiveLinkError,
  getArchiveStore,
  getStructuredStore,
} from '../../storage/index.js';
import { reserveAttachmentSweep } from '../../workspace/writer-guard.js';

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
  const { directory } = settings;
  const result: HistoryResult = {
    at: Date.now(),
    mode: 'archive',
    preview,
    completed: 0,
    skipped: 0,
    failed: 0,
    bytes: 0,
  };
  const store = getArchiveStore();
  const target = () => {
    if (!directory) throw new Error('Archive unavailable');
    return {
      workspace: workspace.id,
      ...store.prepare(workspace.root, directory, preview),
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
  if (store.attachments) {
    progress('attachments');
    const report = emptySweepReport();
    let failed = 0;
    let release: (() => void) | undefined;
    try {
      signal.throwIfAborted();
      if (!preview) release = reserveAttachmentSweep(workspace.root);
      preparing = true;
      const archive = target();
      preparing = false;
      await sweepWorkspace(
        conversations,
        {
          signal,
          mode: preview ? 'report' : 'on',
          unusedAgeMs: 14 * DAY,
          holdMs: DAY,
          maintenance: { target: archive, permanent: false },
        },
        report,
      );
    } catch (error) {
      failure(error);
      failed = 1;
    } finally {
      release?.();
    }
    add('attachments', {
      completed: report.setAside.count,
      bytes: report.setAside.bytes,
      failed,
      skipped: report.skippedSpaces,
    });
    result.restored = report.restored;
    result.expired = { ...report.deleted };
  }
  progress('conversations');
  try {
    signal.throwIfAborted();
    preparing = true;
    const action = { mode: 'archive', target: target() } as const;
    preparing = false;
    add(
      'conversations',
      await compactConversations(signal, { ...action, preview }),
    );
    signal.throwIfAborted();
    progress('expiry');
    result.expired ??= { count: 0, bytes: 0 };
    const archive = target();
    for (const canvasId of await getStructuredStore().spaces().listIds()) {
      signal.throwIfAborted();
      await store.expireConversations(
        { ...archive, canvasId },
        result.at - DAY,
        preview,
        signal,
        result.expired,
        compactionFileStamp,
      );
    }
  } catch (error) {
    failure(error);
    if (result.conversations) {
      result.failed++;
      result.conversations.failed++;
    } else
      add('conversations', { completed: 0, bytes: 0, failed: 1, skipped: 0 });
  }
  return result;
}
