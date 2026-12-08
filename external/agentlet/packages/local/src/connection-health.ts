import WebSocket from 'ws';

import type { Socket } from 'node:net';

/** Bound both the hello exchange and half-open connections after network loss. */
export function monitorConnection(
  socket: WebSocket,
  heartbeatSeconds: number,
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
  const stop = () => {
    clearTimeout(handshakeTimer);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
  };
  socket.on('pong', () => {
    alive = true;
  });
  socket.once('open', () => {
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
