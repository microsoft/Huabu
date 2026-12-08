import { describe, expect, it } from 'vitest';

import {
  decideHeartbeat,
  HEARTBEAT_MIN_BYTES_PER_SECOND,
} from './heartbeat.js';

describe('decideHeartbeat', () => {
  it('pings a connection whose previous ping was answered', () => {
    expect(
      decideHeartbeat({ awaitingPong: false, msSincePing: 0, bytesAhead: 0 }),
    ).toBe('ping');
  });

  it('terminates an idle connection that missed its pong at the next tick', () => {
    expect(
      decideHeartbeat({
        awaitingPong: true,
        msSincePing: 15_000,
        bytesAhead: 300,
      }),
    ).toBe('terminate');
  });

  it('waits while the bytes ahead of the ping could still be on their way', () => {
    // 3.7 MB at 64 KB/s is about 58 s, so a ping 15 s and 45 s behind it waits.
    for (const msSincePing of [15_000, 30_000, 45_000]) {
      expect(
        decideHeartbeat({
          awaitingPong: true,
          msSincePing,
          bytesAhead: 3_726_000,
        }),
      ).toBe('wait');
    }
  });

  it('terminates once even the slowest expected link would have delivered them', () => {
    expect(
      decideHeartbeat({
        awaitingPong: true,
        msSincePing: 60_000,
        bytesAhead: 3_726_000,
      }),
    ).toBe('terminate');
  });

  it('scales the allowed wait with the configured rate', () => {
    const tick = {
      awaitingPong: true,
      msSincePing: 5_000,
      bytesAhead: 100_000,
    };
    expect(decideHeartbeat(tick, 10_000)).toBe('wait');
    expect(decideHeartbeat(tick, 100_000)).toBe('terminate');
  });

  it('allows about a second per 64 KB by default', () => {
    expect(HEARTBEAT_MIN_BYTES_PER_SECOND).toBe(65_536);
    expect(
      decideHeartbeat({
        awaitingPong: true,
        msSincePing: 900,
        bytesAhead: 65_536,
      }),
    ).toBe('wait');
    expect(
      decideHeartbeat({
        awaitingPong: true,
        msSincePing: 1_000,
        bytesAhead: 65_536,
      }),
    ).toBe('terminate');
  });
});
