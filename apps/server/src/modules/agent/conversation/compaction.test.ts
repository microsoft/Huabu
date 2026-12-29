// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { linkSync, unlinkSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

import { FileEventLogStore } from '@agenetes/agenetes';
import { afterEach, expect, it, vi } from 'vitest';

import { compactConversations } from './compaction.js';
import {
  leaveConversationWriters,
  withSoleWriter,
  retainExportHistory,
} from './writer-guard.js';
import { safeJoin } from '../../../utils/fs.js';
import { withSpaceDirHandlesReleased } from '../../storage/index.js';
import {
  mountTestWorkspace,
  type MountedTestStorage,
} from '../../storage/testing.js';
import { canvasAcpNamespace } from '../../workspace/paths.js';
import {
  conversationEventLogStore as events,
  conversationTurnStore as turns,
} from '../agenetes/conversation-stores.js';
import { InboxStore } from '../inbox-store.js';
import * as recent from '../recent-conversation.js';
import { acquireAgentTurn } from '../turn-lease.js';

let mounted: MountedTestStorage;
const canvasId = 'canvas-maintenance';
afterEach(async () => {
  vi.restoreAllMocks();
  leaveConversationWriters();
  await withSpaceDirHandlesReleased(canvasId, () => undefined);
  await mounted.close();
});

async function setup() {
  mounted = await mountTestWorkspace(
    { structured: { kind: 'disk' }, blobs: { kind: 'disk' } },
    'huabu-compaction-',
  );
  await mounted.storage.structured
    .spaces()
    .create({ canvasId, title: 'Maintenance' });
  return canvasAcpNamespace(canvasId);
}

it('repairs only idle Disk conversations and preserves subsequent sequence numbers', async () => {
  const ns = await setup();
  const signal = new AbortController().signal;
  vi.spyOn(InboxStore.prototype, 'hasExecutionState').mockImplementation(
    async (_, id) => id === 'queued',
  );
  for (const id of ['active', 'queued', 'idle'])
    await events.appendTurnStart(ns, id, null);
  const release = acquireAgentTurn('active', ns);
  if (!release) throw new Error('Expected free thread');
  try {
    await compactConversations(signal);
    expect(await events.readRecords(ns, 'active')).toHaveLength(1);
    expect(await events.readRecords(ns, 'queued')).toHaveLength(1);
    expect(await events.readRecords(ns, 'idle')).toHaveLength(0);
    expect(await turns.list(ns, 'idle')).toMatchObject([
      { turn: { isIncomplete: true } },
    ]);
    expect((await events.appendTurnStart(ns, 'idle', null)).seq).toBe(2);
  } finally {
    release();
  }
});

it('retains the source when the recent conversation cannot be repaired', async () => {
  const ns = await setup();
  await events.appendTurnStart(ns, 'pending', null);
  const repair = vi
    .spyOn(recent, 'preserveRecentConversationBeforeHistoryDelete')
    .mockRejectedValueOnce(new Error('Index unavailable'));
  await compactConversations(new AbortController().signal);
  expect(repair).toHaveBeenCalledOnce();
  expect(await events.readRecords(ns, 'pending')).toHaveLength(1);
  expect(await turns.count(ns, 'pending')).toBe(0);
});

it('leaves maintenance to a later pass while a second server holds the workspace', async () => {
  await setup();
  const finish = retainExportHistory(canvasId);
  expect(withSoleWriter(canvasId, () => true)).toBe(false);
  finish();
  expect(withSoleWriter(canvasId, () => true)).toBe(true);
  const peer = new DatabaseSync(
    safeJoin(mounted.workspacePath, '.conversation-writers.sqlite'),
  );
  try {
    peer.exec('BEGIN; SELECT * FROM sqlite_schema');
    expect(withSoleWriter(canvasId, () => true)).toBe(false);
  } finally {
    peer.close();
  }
  expect(withSoleWriter(canvasId, () => true)).toBe(true);
});

it('refuses retirement if the registered lock gains another link', async () => {
  await setup();
  expect(withSoleWriter(canvasId, () => true)).toBe(true);
  const lock = safeJoin(mounted.workspacePath, '.conversation-writers.sqlite');
  const alias = safeJoin(mounted.workspacePath, 'lock-alias');
  linkSync(lock, alias);
  const commit = vi.fn(() => true);
  try {
    expect(withSoleWriter(canvasId, commit)).toBe(false);
    expect(commit).not.toHaveBeenCalled();
  } finally {
    unlinkSync(alias);
  }
  expect(withSoleWriter(canvasId, commit)).toBe(true);
});

it('allows foreground work during a large scan and abandons a changed snapshot', async () => {
  const ns = await setup();
  await turns.count(ns, 'long');
  const writer = new FileEventLogStore();
  writer.appendTurnStart(ns, 'long', null);
  const event = {
    type: 'text_delta' as const,
    data: { content: 'x'.repeat(4096) },
  };
  for (let i = 0; i < 512; i++) writer.append(ns, 'long', event);
  const check = vi
    .spyOn(InboxStore.prototype, 'hasExecutionState')
    .mockResolvedValue(false);
  const run = compactConversations(new AbortController().signal);
  await vi.waitFor(() => expect(check).toHaveBeenCalled(), { interval: 5 });
  await delay(20);
  const other = await events.appendTurnStart(ns, 'foreground', null);
  expect(other.seq).toBe(1);
  writer.append(ns, 'long', event);
  await run;
  expect(await events.readRecords(ns, 'long')).toHaveLength(514);
  expect(await turns.count(ns, 'long')).toBe(0);
});
