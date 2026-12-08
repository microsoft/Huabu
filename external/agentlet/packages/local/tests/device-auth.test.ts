import type { EventEmitter } from 'node:events';
import {
  createHash,
  generateKeyPairSync,
  verify,
} from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deviceProofInput, ENROLLMENT_CODE_ENV } from '@agentlet/protocol';
import { Agentlet, buildAgentProcessEnv } from '../src/agentlet.js';
import { parseCli } from '../src/cli.js';
import { Logger } from '../src/logger.js';
import type { ParentPort } from '../src/credential-vault.js';

interface MockSocket extends EventEmitter {
  url: string;
  sent: string[];
  readyState: number;
  close(): void;
}

const sockets = vi.hoisted(() => [] as MockSocket[]);

vi.mock('ws', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    default: class extends EventEmitter {
      static OPEN = 1;
      readyState = 0;
      sent: string[] = [];
      constructor(readonly url: string) {
        super();
        sockets.push(this as unknown as MockSocket);
      }
      send(data: string) {
        this.sent.push(data);
      }
      close() {
        this.readyState = 3;
        this.emit('close', 1000, Buffer.from('closed'));
      }
      terminate() {
        this.close();
      }
    },
  };
});

const ORIGIN = 'http://127.0.0.1:3001';
const AGENTLET_ID = 'machine-a';
const digest = (text: string) =>
  createHash('sha256').update(text).digest('base64url');

let home: string;
const previousHome = process.env['HOME'];
const initialSignals = {
  SIGINT: process.listeners('SIGINT'),
  SIGTERM: process.listeners('SIGTERM'),
};

/** Parent application holding a prepared synthetic record. */
function parentWithRecord(record: unknown): ParentPort {
  let listener: (event: { data: unknown }) => void = () => {};
  let stored: string | null = record === null ? null : JSON.stringify(record);
  return {
    on: (_event, handler) => {
      listener = handler;
    },
    postMessage: (message: any) => {
      if (message.type === 'agentlet:credential-write') stored = message.value;
      if (!String(message.type).startsWith('agentlet:credential-')) return;
      queueMicrotask(() =>
        listener({
          data: {
            type: 'agentlet:credential-result',
            id: message.id,
            ...(message.type === 'agentlet:credential-read'
              ? { value: stored }
              : {}),
          },
        }),
      );
    },
  };
}

beforeEach(() => {
  sockets.length = 0;
  home = mkdtempSync(join(tmpdir(), 'agentlet-home-'));
  process.env['HOME'] = home;
  vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
});

afterEach(() => {
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    for (const listener of process.listeners(signal))
      if (!initialSignals[signal].includes(listener))
        process.removeListener(signal, listener);
  process.env['HOME'] = previousHome;
  rmSync(home, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('device-authenticated daemon', () => {
  it('answers the control challenge with a key-bound proof and no token', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', {
      namedCurve: 'P-256',
    });
    const jwk = privateKey.export({ format: 'jwk' });
    const record = {
      version: 1,
      origin: ORIGIN,
      agentletId: AGENTLET_ID,
      key: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d },
      enrollment: {
        id: '2b1b2c5e-8f43-4c7e-9d41-0f0a8b9c6d21',
        refreshToken: 'synthetic-refresh',
        accessToken: 'synthetic-access',
        accessExpiresAt: new Date(Date.now() + 600_000).toISOString(),
        pendingOperationId: null,
      },
    };
    const logger = new Logger('error');
    vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const daemon = new Agentlet(
      {
        server: 'ws://127.0.0.1:3001/api/acp/agent',
        token: '',
        deviceAuth: {
          enrollmentUrl: `${ORIGIN}/api/agentlet`,
          store: 'parent-process',
        },
        reconnectMax: 30,
        bufferLimit: 1000,
        heartbeat: 0,
        allowInsecure: true,
        logLevel: 'error',
        agentletId: AGENTLET_ID,
        maxAgents: 1,
      },
      logger,
      parentWithRecord(record),
    );
    await daemon.start();
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    const socket = sockets[0]!;
    const url = new URL(socket.url);
    expect(url.searchParams.get('auth')).toBe('v2');
    expect(url.searchParams.has('token')).toBe(false);
    socket.readyState = 1;
    socket.emit('open');
    // Nothing is said before the host's challenge.
    expect(socket.sent).toHaveLength(0);
    socket.emit(
      'message',
      Buffer.from(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'agentlet/challenge',
          params: { nonce: 'socket-nonce' },
        }),
      ),
      false,
    );
    expect(socket.sent).toHaveLength(1);
    const hello = JSON.parse(socket.sent[0]!);
    expect(hello.method).toBe('agentlet/hello');
    expect(hello.params.auth.accessToken).toBe('synthetic-access');
    expect(
      verify(
        'sha256',
        Buffer.from(
          deviceProofInput(
            'hello',
            ORIGIN,
            'socket-nonce',
            digest('synthetic-access'),
            'agentlet',
            AGENTLET_ID,
            '',
          ),
        ),
        { key: publicKey, dsaEncoding: 'ieee-p1363' },
        Buffer.from(hello.params.auth.signature, 'base64url'),
      ),
    ).toBe(true);
    expect(JSON.stringify(hello)).not.toContain('synthetic-refresh');
  });

  it('explains a stop the host requests after revoking the device', async () => {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = privateKey.export({ format: 'jwk' });
    const fetchMock = vi.fn(async () => new Response(null, { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);
    const entries: Record<string, unknown>[] = [];
    const logger = new Logger('error', undefined, (entry) =>
      entries.push(entry),
    );
    const daemon = new Agentlet(
      {
        server: 'ws://127.0.0.1:3001/api/acp/agent',
        token: '',
        deviceAuth: {
          enrollmentUrl: `${ORIGIN}/api/agentlet`,
          store: 'parent-process',
        },
        reconnectMax: 30,
        bufferLimit: 1000,
        heartbeat: 0,
        allowInsecure: true,
        logLevel: 'error',
        agentletId: AGENTLET_ID,
        maxAgents: 1,
      },
      logger,
      parentWithRecord({
        version: 1,
        origin: ORIGIN,
        agentletId: AGENTLET_ID,
        key: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d },
        enrollment: {
          id: '2b1b2c5e-8f43-4c7e-9d41-0f0a8b9c6d21',
          refreshToken: 'synthetic-refresh',
          accessToken: 'synthetic-access',
          accessExpiresAt: new Date(Date.now() + 600_000).toISOString(),
          pendingOperationId: null,
        },
      }),
    );
    await daemon.start();
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    const socket = sockets[0]!;
    socket.readyState = 1;
    socket.emit('open');
    const send = (message: unknown) =>
      socket.emit('message', Buffer.from(JSON.stringify(message)), false);
    send({
      jsonrpc: '2.0',
      method: 'agentlet/challenge',
      params: { nonce: 'n' },
    });
    send({ jsonrpc: '2.0', id: 1, result: { sessionId: 'control' } });
    send({
      jsonrpc: '2.0',
      method: 'server/shutdown',
      params: { reason: 'Device enrollment revoked' },
    });
    await vi.waitFor(() => expect(process.exit).toHaveBeenCalledWith(1));
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      `${ORIGIN}/api/agentlet/challenge`,
    );
    expect(entries).toContainEqual(
      expect.objectContaining({
        event: 'authentication_failed',
        message: expect.stringContaining('no longer accepts this device'),
      }),
    );
    vi.unstubAllGlobals();
  });

  it('stops with guidance when no enrollment is stored', async () => {
    const entries: Record<string, unknown>[] = [];
    const logger = new Logger('error', undefined, (entry) =>
      entries.push(entry),
    );
    const daemon = new Agentlet(
      {
        server: 'ws://127.0.0.1:3001/api/acp/agent',
        token: '',
        deviceAuth: {
          enrollmentUrl: `${ORIGIN}/api/agentlet`,
          store: 'parent-process',
        },
        reconnectMax: 30,
        bufferLimit: 1000,
        heartbeat: 0,
        allowInsecure: true,
        logLevel: 'error',
        agentletId: AGENTLET_ID,
        maxAgents: 1,
      },
      logger,
      parentWithRecord(null),
    );
    await daemon.start();
    await vi.waitFor(() => expect(process.exit).toHaveBeenCalledWith(1));
    expect(sockets).toHaveLength(0);
    expect(entries).toContainEqual(
      expect.objectContaining({
        event: 'authentication_failed',
        message: expect.stringContaining('not enrolled'),
      }),
    );
  });
});


function enrolledRecord() {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = privateKey.export({ format: 'jwk' });
  return {
    version: 1,
    origin: ORIGIN,
    agentletId: AGENTLET_ID,
    key: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d },
    enrollment: {
      id: '2b1b2c5e-8f43-4c7e-9d41-0f0a8b9c6d21',
      refreshToken: 'synthetic-refresh',
      accessToken: 'synthetic-access',
      accessExpiresAt: new Date(Date.now() + 600_000).toISOString(),
      pendingOperationId: null,
    },
  };
}

async function connectedDaemon(entries: Record<string, unknown>[]) {
  const logger = new Logger('error', undefined, (entry) => entries.push(entry));
  const daemon = new Agentlet(
    {
      server: 'ws://127.0.0.1:3001/api/acp/agent',
      token: '',
      deviceAuth: {
        enrollmentUrl: `${ORIGIN}/api/agentlet`,
        store: 'parent-process',
      },
      reconnectMax: 30,
      bufferLimit: 1000,
      heartbeat: 0,
      allowInsecure: true,
      logLevel: 'error',
      agentletId: AGENTLET_ID,
      maxAgents: 1,
    },
    logger,
    parentWithRecord(enrolledRecord()),
  );
  await daemon.start();
  await vi.waitFor(() => expect(sockets).toHaveLength(1));
  const socket = sockets[0]!;
  socket.readyState = 1;
  socket.emit('open');
  const send = (message: unknown) =>
    socket.emit('message', Buffer.from(JSON.stringify(message)), false);
  send({ jsonrpc: '2.0', method: 'agentlet/challenge', params: { nonce: 'n' } });
  return { send };
}

describe('device hello failures', () => {
  it('leaves the credential alone when the same device is already connected', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 500 }));
    vi.stubGlobal('fetch', fetchMock);
    const entries: Record<string, unknown>[] = [];
    const { send } = await connectedDaemon(entries);
    send({
      jsonrpc: '2.0',
      id: 1,
      error: {
        code: -32600,
        message: `Agentlet ID "${AGENTLET_ID}" is already connected.`,
      },
    });
    await vi.waitFor(() => expect(process.exit).toHaveBeenCalledWith(1));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(entries).toContainEqual(
      expect.objectContaining({
        event: 'handshake_failed',
        action: expect.stringContaining('no other Agentlet'),
      }),
    );
    expect(entries.some((e) => e.event === 'authentication_failed')).toBe(false);
    vi.unstubAllGlobals();
  });

  it('dials again after a handshake timeout without renewing', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 500 }));
    vi.stubGlobal('fetch', fetchMock);
    const { send } = await connectedDaemon([]);
    send({ jsonrpc: '2.0', id: 1, error: { code: -32003, message: 'Handshake timeout' } });
    await vi.waitFor(() => expect(sockets).toHaveLength(2), { timeout: 3000 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(process.exit).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('renews after an authentication refusal before dialing again', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    const { send } = await connectedDaemon([]);
    send({ jsonrpc: '2.0', id: 1, error: { code: -32001, message: 'Device credential refused' } });
    await vi.waitFor(
      () =>
        expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
          `${ORIGIN}/api/agentlet/challenge`,
        ),
      { timeout: 3000 },
    );
    vi.unstubAllGlobals();
  });

  it('refuses a socket host other than the enrollment host before any network use', () => {
    const make = (server: string, enrollmentUrl: string) =>
      new Agentlet(
        {
          server,
          token: '',
          deviceAuth: { enrollmentUrl, store: 'parent-process' },
          reconnectMax: 30,
          bufferLimit: 1000,
          heartbeat: 0,
          allowInsecure: true,
          logLevel: 'error',
          agentletId: AGENTLET_ID,
          maxAgents: 1,
        },
        new Logger('error'),
        parentWithRecord(null),
      );
    expect(() =>
      make('ws://127.0.0.1:3002/api/acp/agent', `${ORIGIN}/api/agentlet`),
    ).toThrow(/same host/);
    expect(() =>
      make('wss://evil.example/api/acp/agent', 'https://host.example/api/agentlet'),
    ).toThrow(/same host/);
    expect(() =>
      make('wss://HOST.example:443/api/acp/agent', 'https://host.example/api/agentlet'),
    ).not.toThrow();
    expect(sockets).toHaveLength(0);
  });
});

describe('device credential isolation', () => {
  it('reads the enrollment code once and removes it from the environment', () => {
    process.env[ENROLLMENT_CODE_ENV] = 'one-time-code';
    process.env['AGENTLET_TOKEN'] = 'legacy-token';
    const { options } = parseCli([
      'node',
      'agentlet',
      'daemon',
      '--server',
      'wss://host.example/api/acp/agent',
      '--enrollment-url',
      'https://host.example/api/agentlet',
    ]);
    expect(options.deviceAuth).toEqual({
      enrollmentUrl: 'https://host.example/api/agentlet',
      store: 'secret-service',
      enrollmentCode: 'one-time-code',
    });
    expect(options.token).toBe('');
    expect(process.env[ENROLLMENT_CODE_ENV]).toBeUndefined();
    expect(process.env['AGENTLET_TOKEN']).toBeUndefined();
  });

  it('gives agents no daemon credential in device mode', () => {
    const env = buildAgentProcessEnv(
      'wss://host.example/api/acp/agent',
      undefined,
      {},
      {},
      { PATH: '/bin', AGENTLET_TOKEN: 'inherited' },
    );
    expect(env['AGENTLET_SERVER']).toBe('wss://host.example/api/acp/agent');
    // Inherited values are removed by the CLI before any agent starts.
    expect(
      buildAgentProcessEnv('wss://x', undefined, {}, {}, { PATH: '/bin' }),
    ).not.toHaveProperty('AGENTLET_TOKEN');
    expect(env['PATH']).toBe('/bin');
  });
});
