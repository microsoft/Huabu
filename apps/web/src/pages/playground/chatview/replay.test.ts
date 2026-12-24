// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { expect, it } from 'vitest';

import { endTick, lastPage, permissionTick, replay } from './replay';

it('reconciles the provisional send and overlapping pages without duplicate rows', () => {
  expect(replay(0, 0, false).messages.at(-2)?.id).toBe('local');
  const { messages } = replay(1, lastPage, false);
  expect(new Set(messages.map((m) => m.id)).size).toBe(messages.length);
  expect(messages.filter((m) => m.role === 'user').map((m) => m.id)).toEqual([
    'run:0',
  ]);
  expect(messages.slice(-8)).toEqual(replay(1, 0, false).messages);
});

it('replays cumulative tool snapshots without reviving a resolved request', () => {
  const waiting = replay(permissionTick, 0, false);
  expect(waiting.pending).toBe('simulated-review');
  const done = replay(endTick, 0, false);
  expect(done.pending).toBeNull();
  expect(replay(endTick, 0, false)).toEqual(done);
  const last = done.messages.at(-1);
  if (last?.role !== 'assistant') throw new Error('Expected assistant');
  expect(
    last.segments.filter((s) => s.kind === 'tool').map((s) => s.status),
  ).toEqual(['completed', 'completed']);
});
