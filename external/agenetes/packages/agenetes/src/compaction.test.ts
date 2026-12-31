import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  rmSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, expect, it } from 'vitest';

import { prepareCompaction } from './compaction.js';
import { FileEventLogStore } from './event-log.js';
import { materializeHistory } from './materialize-history.js';
import { FileTurnStore, StaleTurnCursorError } from './turn-store.js';

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'agenetes-checkpoint-'));
  const ns = { name: 'space', storage: { root } };
  const turns = new FileTurnStore();
  const events = new FileEventLogStore(turns);
  const id = 'thread';
  const file = join(root, 'chat_v2', id + '.events.jsonl');
  const db = join(root, 'chat_v2', 'turns.sqlite');
  const plan = () => prepareCompaction(file, db, id);
  cleanup.push(() => {
    turns.close(ns);
    rmSync(root, { recursive: true, force: true });
  });
  const start = (content: string) =>
    events.appendTurnStart(ns, id, { type: 'user_text', content });
  const complete = (content: string) => {
    const first = start(content);
    const last = events.append(ns, id, {
      type: 'text_delta',
      data: { content },
    });
    turns.append(ns, id, {
      seqStart: first.seq,
      seqEnd: last.seq,
      turn: {
        request: first.request,
        transcript: [{ type: 'text', data: { content } }],
      },
    });
  };
  return { ns, id, file, events, turns, plan, start, complete };
}

it('retains ordered interrupted runs, invalidates old references and resumes above the checkpoint', () => {
  const { ns, id, file, events, turns, plan, start, complete } = fixture();
  complete('first');
  start('interrupted');
  events.append(ns, id, { type: 'text_delta', data: { content: 'partial' } });
  start('no response');
  complete('later');
  start('tail');
  const before = materializeHistory(
    turns.list(ns, id),
    events.readRecords(ns, id),
  );
  const ref = turns.page(ns, id, { limit: 1 }).groups[0]!.id;
  const snapshot = plan();
  expect(events.compact(ns, id, snapshot)).toBe(true);
  expect(existsSync(file)).toBe(false);
  expect(turns.list(ns, id).map((r) => r.turn)).toEqual(before);
  expect(turns.list(ns, id).map((r) => r.seqStart)).toEqual([1, 3, 5, 6, 8]);
  expect(() => turns.get(ns, id, ref)).toThrow(StaleTurnCursorError);
  turns.close(ns);
  const restarted = new FileEventLogStore(turns);
  expect(restarted.appendTurnStart(ns, id, null).seq).toBe(9);
  expect(restarted.compact(ns, id, plan())).toBe(true);
  expect(turns.count(ns, id)).toBe(6);
});

it('survives replay of a committed checkpoint with its old file still present and preserves it on move', () => {
  const { ns, id, file, events, turns, plan, start } = fixture();
  start('request');
  events.append(ns, id, {
    type: 'done',
    data: { message: '', meta: { stopReason: 'cancelled' } },
  });
  const old = readFileSync(file);
  expect(events.compact(ns, id, plan())).toBe(true);
  writeFileSync(file, old);
  expect(events.compact(ns, id, plan())).toBe(true);
  expect(turns.list(ns, id)).toMatchObject([
    { turn: { isIncomplete: true, meta: { stopReason: 'cancelled' } } },
  ]);
  events.replace(ns, 'copy', []);
  turns.replace(ns, 'copy', turns.list(ns, id));
  expect(events.appendTurnStart(ns, 'copy', null).seq).toBe(3);
});

it.skipIf(process.platform === 'win32')(
  'keeps events when the cached connection belongs to a replaced database',
  () => {
    const { ns, id, file, events, turns, plan, start } = fixture();
    start('original');
    const directory = join(ns.storage.root, 'chat_v2');
    const moved = join(ns.storage.root, 'previous');
    renameSync(directory, moved);
    const replacement = new FileTurnStore();
    try {
      new FileEventLogStore(replacement).appendTurnStart(ns, id, null);
      const snapshot = plan();
      expect(events.compact(ns, id, snapshot)).toBe(false);
      expect(existsSync(file)).toBe(true);
      expect(replacement.checkpoint(ns, id)).toBeUndefined();
      expect(turns.checkpoint(ns, id)).toBeUndefined();
    } finally {
      replacement.close(ns);
      renameSync(directory, join(ns.storage.root, 'replacement'));
      renameSync(moved, directory);
    }
  },
);

it('refuses late appends, a racing fold and an invalid tail without removing data', () => {
  const { ns, id, file, events, turns, plan, start } = fixture();
  const first = start('request');
  const stale = plan();
  events.append(ns, id, { type: 'text_delta', data: { content: 'more' } });
  expect(events.compact(ns, id, stale)).toBe(false);
  const racing = plan();
  turns.append(ns, id, {
    turn: { request: first.request, transcript: [] },
    seqStart: 1,
    seqEnd: 2,
  });
  expect(events.compact(ns, id, racing)).toBe(false);
  expect(plan).toThrow(/projection/);
  appendFileSync(file, '{"seq":3');
  expect(plan).toThrow(/Unterminated/);
  expect(existsSync(file)).toBe(true);
});
