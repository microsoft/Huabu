/** What one heartbeat tick should do with a connection. */
export type HeartbeatAction = 'ping' | 'wait' | 'terminate';

/**
 * The slowest link a connection is still expected to be usable on. A ping is
 * answered only after the peer has read everything written before it, so a
 * ping behind N bytes may take N / this rate to come back.
 */
export const HEARTBEAT_MIN_BYTES_PER_SECOND = 64 * 1024;

export interface HeartbeatTick {
  /** A ping was sent and has not been answered yet. */
  awaitingPong: boolean;
  /** Time since that ping was sent. */
  msSincePing: number;
  /** Bytes written to the connection ahead of that ping, since the last ping the peer answered. */
  bytesAhead: number;
}

/**
 * Decide what a heartbeat tick does with one connection.
 *
 * A ping travels behind everything already written, and the peer can only
 * answer it after reading all of that. A large frame on a slow link therefore
 * delays the pong by the time the frame takes to arrive, and a late pong says
 * nothing about the peer meanwhile. The allowed wait grows with the bytes
 * ahead of the ping, so an idle connection is still dropped at the next tick
 * and a connection carrying a large frame gets the time that frame needs.
 */
export function decideHeartbeat(
  tick: HeartbeatTick,
  minBytesPerSecond: number = HEARTBEAT_MIN_BYTES_PER_SECOND,
): HeartbeatAction {
  if (!tick.awaitingPong) return 'ping';
  const allowedMs = (tick.bytesAhead / minBytesPerSecond) * 1000;
  return tick.msSincePing < allowedMs ? 'wait' : 'terminate';
}

/** One ping that has been sent and not yet answered. */
interface OutstandingPing {
  seq: number;
  /** `socket.bytesWritten` when the ping was sent, i.e. everything ahead of it. */
  bytesAtPing: number;
  sentAt: number;
}

/**
 * Bookkeeping for one connection's heartbeat. Each ping carries a sequence
 * number that the peer echoes in its pong, so an answer confirms exactly the
 * bytes written ahead of the ping it belongs to. A late pong for an older ping
 * can never vouch for bytes queued behind a newer one.
 */
export class HeartbeatLedger {
  private nextSeq = 1;
  private outstanding: OutstandingPing[] = [];
  private confirmedBytes = 0;
  private heardAt = Number.NEGATIVE_INFINITY;
  private bytesFromPeer = 0;

  /**
   * @param heartbeatIntervalMs The tick interval. After the peer was last
   * heard, a missing pong is tolerated for at least this long, because a peer
   * that is busy sending may have its pong queued behind its own frames.
   */
  constructor(private readonly heartbeatIntervalMs: number) {}

  /** The peer sent a frame. It is alive, but has not necessarily read what we queued. */
  heard(now: number): void {
    this.heardAt = now;
  }

  /** The peer answered ping `seq`, which also answers every earlier one. */
  answered(seq: number): void {
    const index = this.outstanding.findIndex((ping) => ping.seq === seq);
    if (index === -1) return;
    this.confirmedBytes = Math.max(
      this.confirmedBytes,
      this.outstanding[index].bytesAtPing,
    );
    this.outstanding.splice(0, index + 1);
  }

  /** The peer answered a ping without echoing our sequence number. */
  answeredOldest(): void {
    if (this.outstanding.length > 0) this.answered(this.outstanding[0].seq);
  }

  /**
   * Decide what this tick does. For `ping`, `seq` is the sequence number the
   * caller must send as the ping payload.
   */
  tick(
    now: number,
    bytesWritten: number,
    bytesRead = 0,
  ): { action: HeartbeatAction; seq?: number } {
    // Bytes arriving from the peer prove it is alive even before they add up
    // to a whole frame. A peer sending a large frame queues its pong behind
    // it, and a peer receiving one pings while the bytes keep arriving, which
    // this side cannot see for itself once a proxy has taken them.
    if (bytesRead > this.bytesFromPeer) {
      this.bytesFromPeer = bytesRead;
      this.heardAt = now;
    }
    const oldest = this.outstanding[0];
    if (!oldest) {
      const seq = this.nextSeq++;
      this.outstanding.push({ seq, bytesAtPing: bytesWritten, sentAt: now });
      return { action: 'ping', seq };
    }
    const action = decideHeartbeat({
      awaitingPong: true,
      msSincePing: now - Math.max(oldest.sentAt, this.heardAt),
      bytesAhead: oldest.bytesAtPing - this.confirmedBytes,
    });
    if (
      action === 'terminate' &&
      now - this.heardAt < this.heartbeatIntervalMs
    ) {
      return { action: 'wait' };
    }
    return { action };
  }
}
