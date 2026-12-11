import { describe, expect, it } from 'vitest';

import {
  decideHeartbeat,
  HEARTBEAT_MIN_BYTES_PER_SECOND,
  HeartbeatLedger,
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

describe('HeartbeatLedger', () => {
  const BIG = 3_726_000;

  it('pings a connection with nothing outstanding and numbers the pings', () => {
    const ledger = new HeartbeatLedger(15_000);
    expect(ledger.tick(0, 100)).toEqual({ action: 'ping', seq: 1 });
    ledger.answered(1);
    expect(ledger.tick(15_000, 200)).toEqual({ action: 'ping', seq: 2 });
  });

  it('terminates an idle connection whose ping went unanswered for a tick', () => {
    const ledger = new HeartbeatLedger(15_000);
    ledger.tick(0, 100);
    expect(ledger.tick(15_000, 100).action).toBe('terminate');
  });

  it('does not ping again while one is outstanding', () => {
    const ledger = new HeartbeatLedger(15_000);
    ledger.tick(0, BIG);
    expect(ledger.tick(15_000, BIG)).toEqual({ action: 'wait' });
  });

  it('keeps a peer message from answering the outstanding ping', () => {
    // A frame proves the peer is alive, not that it has read what was queued
    // behind the previous pong. The ping stays outstanding with its own bytes.
    const ledger = new HeartbeatLedger(15_000);
    ledger.tick(0, 1_000);
    ledger.answered(1);
    expect(ledger.tick(15_000, 1_000 + BIG)).toEqual({
      action: 'ping',
      seq: 2,
    });
    ledger.heard(16_000);
    expect(ledger.tick(30_000, 1_000 + BIG)).toEqual({ action: 'wait' });
    expect(ledger.tick(90_000, 1_000 + BIG).action).toBe('terminate');
  });

  it('ignores a pong it does not recognise, so a stale one cannot vouch for newer bytes', () => {
    const ledger = new HeartbeatLedger(15_000);
    ledger.tick(0, 1_000);
    ledger.answered(1);
    ledger.tick(15_000, 1_000 + BIG);
    // A duplicate or late pong for the first ping arrives while the second,
    // which has the large frame ahead of it, is outstanding.
    ledger.answered(1);
    expect(ledger.tick(30_000, 1_000 + BIG)).toEqual({ action: 'wait' });
  });

  it('confirms exactly the bytes ahead of the ping that was answered', () => {
    const ledger = new HeartbeatLedger(15_000);
    ledger.tick(0, BIG);
    ledger.answered(1);
    // Nothing is owed for those bytes any more, so a silent peer is dropped
    // at the next tick instead of being given time for them again.
    ledger.tick(15_000, BIG + 500);
    expect(ledger.tick(30_000, BIG + 500).action).toBe('terminate');
  });

  it('lets a pong without our sequence number answer the oldest ping', () => {
    const ledger = new HeartbeatLedger(15_000);
    ledger.tick(0, 100);
    ledger.answeredOldest();
    expect(ledger.tick(15_000, 100)).toEqual({ action: 'ping', seq: 2 });
  });

  it('counts a peer message as a sign of life when the allowance is running', () => {
    const ledger = new HeartbeatLedger(15_000);
    ledger.tick(0, BIG);
    ledger.heard(50_000);
    // 58 s are allowed from the last sign of life, not from the ping.
    expect(ledger.tick(100_000, BIG)).toEqual({ action: 'wait' });
    expect(ledger.tick(120_000, BIG).action).toBe('terminate');
  });

  it('gives a peer that was just heard at least one heartbeat interval before dropping it', () => {
    // With little outbound data the byte allowance is a few milliseconds, but
    // a busy peer can have its pong queued behind frames it is still sending.
    const ledger = new HeartbeatLedger(15_000);
    ledger.tick(0, 100);
    ledger.heard(14_000);
    expect(ledger.tick(15_000, 100)).toEqual({ action: 'wait' });
    expect(ledger.tick(30_000, 100).action).toBe('terminate');
  });

  it('keeps a connection whose peer keeps saying that the frame is still arriving', () => {
    // 3.7 MB at the assumed 64 KB/s is 58 s. A link at half that rate needs
    // twice as long, and the peer pings every few seconds while it receives.
    const ledger = new HeartbeatLedger(15_000);
    ledger.tick(0, BIG, 0);
    for (let now = 15_000; now <= 120_000; now += 15_000) {
      expect(ledger.tick(now, BIG, now / 100)).toEqual({ action: 'wait' });
    }
  });

  it('drops the connection once the peer goes quiet for longer than the bytes allow', () => {
    const ledger = new HeartbeatLedger(15_000);
    ledger.tick(0, BIG, 0);
    expect(ledger.tick(105_000, BIG, 800)).toEqual({ action: 'wait' });
    // 58 s are allowed from the last bytes the peer sent.
    expect(ledger.tick(150_000, BIG, 800)).toEqual({ action: 'wait' });
    expect(ledger.tick(165_000, BIG, 800).action).toBe('terminate');
  });

  it('counts bytes arriving from the peer as a sign of life before they form a frame', () => {
    // The peer is sending a large frame of its own, with its pong queued behind.
    const ledger = new HeartbeatLedger(15_000);
    ledger.tick(0, 100, 0);
    expect(ledger.tick(15_000, 100, 500_000)).toEqual({ action: 'wait' });
    expect(ledger.tick(30_000, 100, 900_000)).toEqual({ action: 'wait' });
    expect(ledger.tick(45_000, 100, 900_000).action).toBe('terminate');
  });
});
