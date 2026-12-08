import type { Socket } from 'node:net';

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

/** What the gateway remembers about one connection between heartbeat ticks. */
export interface HeartbeatState {
  socket: Pick<Socket, 'bytesWritten'>;
  /** When the unanswered ping was sent, or null when none is outstanding. */
  pingAt: number | null;
  /** `socket.bytesWritten` when that ping was sent. */
  bytesAtPing: number;
  /** `bytesAtPing` of the last ping the peer answered. */
  confirmedBytes: number;
}
