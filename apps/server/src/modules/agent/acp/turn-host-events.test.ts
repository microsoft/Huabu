// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  STEER_SETTLE_MS,
  beginTurnSteer,
  registerTurnHostEvents,
} from './turn-host-events.js';

describe('turn host events', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('waits for a slow acknowledgement and records it in the same turn', async () => {
    const buffer: never[] = [];
    const turn = registerTurnHostEvents('c', 't', buffer);
    const lease = beginTurnSteer('c', 't');
    if (!lease) throw new Error('no lease');
    const settled = turn.settleSteers();
    // Well past the old 3 s bound, still inside the current one.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(lease.record({ type: 'user_steer', data: { content: 'x' } })).toBe(
      true,
    );
    lease.release();
    await settled;
    expect(buffer).toHaveLength(1);
    turn.stop();
  });

  it('gives up on an acknowledgement that never comes', async () => {
    const turn = registerTurnHostEvents('c', 't2', []);
    const lease = beginTurnSteer('c', 't2');
    if (!lease) throw new Error('no lease');
    const settled = turn.settleSteers();
    await vi.advanceTimersByTimeAsync(STEER_SETTLE_MS);
    await settled;
    expect(lease.record({ type: 'user_steer', data: { content: 'x' } })).toBe(
      false,
    );
    expect(beginTurnSteer('c', 't2')).toBeNull();
    turn.stop();
  });
});
