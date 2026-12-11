import WebSocket from 'ws';

import type { Socket } from 'node:net';

/** How often the peer is told that its bytes are still arriving. */
export const RECEIVE_PROGRESS_INTERVAL_MS = 5_000;

/**
 * Fewest bytes arriving within one interval that are worth a report. The
 * peer's pong to a report is itself a few bytes, so anything that small must
 * not trigger the next report.
 */
export const RECEIVE_PROGRESS_MIN_BYTES = 4 * 1024;

/**
 * Bound both the hello exchange and half-open connections after network loss,
 * and tell the peer while its bytes are still arriving.
 */
export function monitorConnection(
  socket: WebSocket,
  heartbeatSeconds: number,
  progressIntervalMs: number = RECEIVE_PROGRESS_INTERVAL_MS,
): { handshakeComplete(): void; stop(): void } {
  let alive = true;
  // The peer answers a ping only after it has written everything queued ahead
  // of it, so a large frame on a slow link delays the pong. Bytes still
  // arriving from the peer prove it is alive just as well as a pong does.
  let tcp: Socket | undefined;
  let bytesRead = 0;
  socket.once('upgrade', (response) => {
    tcp = response.socket;
  });
  const handshakeTimer = setTimeout(() => socket.terminate(), 10_000);
  handshakeTimer.unref();
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let progressTimer: ReturnType<typeof setInterval> | undefined;
  const stop = () => {
    clearTimeout(handshakeTimer);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (progressTimer) clearInterval(progressTimer);
  };
  socket.on('pong', () => {
    alive = true;
  });
  socket.once('open', () => {
    // The peer cannot see how much of a large frame has reached us: a proxy in
    // between takes the bytes off its hands at once. It pings behind the frame
    // and we can answer only after reading all of it, so on a slow link the
    // peer would give up on a connection that is working. A ping sent only
    // when more bytes have arrived tells it the frame is still on its way.
    let reported = tcp?.bytesRead ?? 0;
    progressTimer = setInterval(() => {
      const received = tcp?.bytesRead ?? 0;
      const arrived = received - reported;
      reported = received;
      if (arrived < RECEIVE_PROGRESS_MIN_BYTES) return;
      if (socket.readyState === WebSocket.OPEN) socket.ping();
    }, progressIntervalMs);
    progressTimer.unref();
    if (heartbeatSeconds <= 0) return;
    heartbeatTimer = setInterval(() => {
      const received = tcp?.bytesRead ?? 0;
      if (received > bytesRead) alive = true;
      bytesRead = received;
      if (!alive) {
        socket.terminate();
        return;
      }
      if (socket.readyState === WebSocket.OPEN) {
        alive = false;
        socket.ping();
      }
    }, heartbeatSeconds * 1000);
    heartbeatTimer.unref();
  });
  socket.once('close', stop);
  return {
    handshakeComplete: () => clearTimeout(handshakeTimer),
    stop,
  };
}
