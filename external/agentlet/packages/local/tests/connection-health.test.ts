import { createServer } from 'node:http';
import type { Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { monitorConnection } from '../src/connection-health.js';

afterEach(() => vi.useRealTimers());

describe('connection health watchdog', () => {
  async function connect(
    autoPong: boolean,
    onPeer?: (peer: WebSocket) => void,
    heartbeatSeconds = 0.02,
  ) {
    const server = createServer();
    const gateway = new WebSocketServer({ server, autoPong });
    if (onPeer) gateway.on('connection', onPeer);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('Missing server address');
    const client = new WebSocket(`ws://127.0.0.1:${address.port}`);
    const upgraded = new Promise<Socket>((resolve) =>
      client.once('upgrade', (response) => resolve(response.socket)),
    );
    const health = monitorConnection(client, heartbeatSeconds, 10);
    const closed = new Promise<void>((resolve) =>
      client.once('close', () => resolve()),
    );
    await new Promise<void>((resolve) => client.once('open', resolve));
    health.handshakeComplete();
    return {
      client,
      tcp: await upgraded,
      closed,
      health,
      cleanup: async () => {
        client.terminate();
        await closed;
        for (const socket of gateway.clients) socket.terminate();
        await new Promise<void>((resolve) => gateway.close(() => resolve()));
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  }

  it('terminates a half-open connection even when no close event arrives from the peer', async () => {
    const connection = await connect(false);
    try {
      await connection.closed;
      expect(connection.client.readyState).toBe(WebSocket.CLOSED);
    } finally {
      await connection.cleanup();
    }
  });

  it('keeps a responsive connection alive', async () => {
    const connection = await connect(true);
    try {
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(connection.client.readyState).toBe(WebSocket.OPEN);
    } finally {
      await connection.cleanup();
    }
  });

  it('bounds an application handshake and clears its timers on close', async () => {
    const connection = await connect(true);
    connection.health.stop();
    try {
      vi.useFakeTimers();
      const terminate = vi.spyOn(connection.client, 'terminate');
      const health = monitorConnection(connection.client, 0);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(terminate).toHaveBeenCalledTimes(1);
      health.stop();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      await connection.cleanup();
    }
  });

  // The peer queues its pong behind a large frame, so on a slow link the pong
  // arrives only after the whole frame has. Reading one chunk per turn stands
  // in for that slow link.
  function readSlowly(tcp: Socket) {
    tcp.pause();
    tcp.on('data', () => tcp.pause());
    const pump = setInterval(() => tcp.resume(), 5);
    return () => clearInterval(pump);
  }

  it('keeps a connection that is still receiving a large frame from a slow peer', async () => {
    const frame = Buffer.alloc(4 * 1024 * 1024, 1).toString('base64');
    const connection = await connect(true, (peer) => peer.send(frame));
    const stopReading = readSlowly(connection.tcp);
    try {
      const received = await new Promise<number | 'closed'>((resolve) => {
        connection.client.once('message', (data) =>
          resolve((data as Buffer).length),
        );
        connection.client.once('close', () => resolve('closed'));
      });
      expect(received).toBe(frame.length);
    } finally {
      stopReading();
      await connection.cleanup();
    }
  });

  // The watchdog's own heartbeat is switched off, so every ping is a report.
  const connectReportingOnly = (onPeer: (peer: WebSocket) => void) =>
    connect(true, onPeer, 0);

  it('pings the peer while a large frame is still arriving', async () => {
    const frame = Buffer.alloc(4 * 1024 * 1024, 1).toString('base64');
    let pings = 0;
    const connection = await connectReportingOnly((peer) => {
      peer.on('ping', () => pings++);
      peer.send(frame);
    });
    const stopReading = readSlowly(connection.tcp);
    try {
      await new Promise<void>((resolve) =>
        connection.client.once('message', () => resolve()),
      );
      expect(pings).toBeGreaterThan(1);
    } finally {
      stopReading();
      await connection.cleanup();
    }
  });

  it('does not ping for the few bytes of a pong', async () => {
    let pings = 0;
    const connection = await connectReportingOnly((peer) => {
      peer.on('ping', () => pings++);
      // Small frames keep arriving, as pongs and heartbeat pings would.
      const drip = setInterval(() => peer.ping(), 5);
      peer.once('close', () => clearInterval(drip));
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(pings).toBe(0);
    } finally {
      await connection.cleanup();
    }
  });

  it('terminates a connection that stopped receiving a large frame altogether', async () => {
    const frame = Buffer.alloc(4 * 1024 * 1024, 1).toString('base64');
    const connection = await connect(true, (peer) => peer.send(frame));
    connection.tcp.pause();
    try {
      await connection.closed;
      expect(connection.client.readyState).toBe(WebSocket.CLOSED);
    } finally {
      await connection.cleanup();
    }
  });
});
