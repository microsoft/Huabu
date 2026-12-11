import type { EventEmitter } from 'node:events';
import {
  createHash,
  generateKeyPairSync,
  verify,
} from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  deviceProofInput,
  ENROLLMENT_CODE_ENV,
  type AgentletHelloResult,
} from '@agentlet/protocol';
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
const registration = {
  agentletId: AGENTLET_ID,
  status: 'registered',
} satisfies AgentletHelloResult;
const digest = (text: string) =>
  createHash('sha256').update(text).digest('base64url');

let home: string;
/** Daemons a test started; stopped after it so none reconnects into the next. */
const daemons: Agentlet[] = [];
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

afterEach(async () => {
  await Promise.allSettled(daemons.splice(0).map((daemon) => daemon.forceStop()));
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
    send({ jsonrpc: '2.0', id: 1, result: registration });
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
  daemons.push(daemon);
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
  it.each([
    { agentletId: AGENTLET_ID },
    { agentletId: AGENTLET_ID, status: 'connected' },
    { status: 'registered' },
  ])('refuses a non-registration acknowledgement: %j', async (result) => {
    const entries: Record<string, unknown>[] = [];
    const { send } = await connectedDaemon(entries);
    send({ jsonrpc: '2.0', id: 1, result });
    expect(sockets[0]!.readyState).toBe(3);
    expect(entries).not.toContainEqual(
      expect.objectContaining({ event: 'daemon_ready' }),
    );
    expect(process.exit).not.toHaveBeenCalled();
  });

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

describe('session credential preparation', () => {
  it.each(['lost', 'replaced'] as const)(
    'starts nothing when control is %s while the session credential is prepared',
    async (change) => {
      const { DeviceCredentials } = await import('../src/device-credentials.js');
      const { AgentProcess } = await import('../src/agent-process.js');
      const { send } = await connectedDaemon([]);
      send({ jsonrpc: '2.0', id: 1, result: registration });
      const control = sockets[0]!;
      let release!: (value: unknown) => void;
      const prepared = {
        accessToken: 'synthetic-access',
        expiresAt: Date.now() + 600_000,
        enrollmentId: 'e',
        refreshToken: 'r',
        key: null,
      };
      // Only the spawn's preparation is held; a reconnect gets access at once.
      const access = vi
        .spyOn(DeviceCredentials.prototype, 'access')
        .mockImplementationOnce(
          () => new Promise((resolve) => (release = resolve)) as never,
        )
        .mockResolvedValue(prepared as never);
      const start = vi.spyOn(AgentProcess.prototype, 'start');
      send({
        jsonrpc: '2.0',
        id: 7,
        method: 'server/spawn',
        params: { sessionSpec: { command: 'node -e 0', cwd: home } },
      });
      await vi.waitFor(() => expect(access).toHaveBeenCalled());
      control.close();
      if (change === 'replaced')
        await vi.waitFor(() => expect(sockets).toHaveLength(2), {
          timeout: 3000,
        });
      release(prepared);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(start).not.toHaveBeenCalled();
      // No session socket was dialed and no spawn result reached any control.
      expect(sockets.some((s) => new URL(s.url).searchParams.get('role') === 'session')).toBe(false);
      expect(
        sockets.flatMap((s) => s.sent).some((m) => JSON.parse(m).id === 7),
      ).toBe(false);
    },
  );
});

describe('pre-dial session credential', () => {
  /** A small ACP agent: answers initialize and session/new. After it has a
   * session it can emit command-list updates at the given delays, start an
   * ordinary helper in its own process group (writing the helper's PID to
   * `helperPidFile`), and exit after `exitAfterSessionMs`. */
  function fakeAgent(
    behaviour: {
      commandsAtMs?: number[];
      helperPidFile?: string;
      exitAfterSessionMs?: number;
    } = {},
  ): string {
    const script = join(home, `agent-${Math.random().toString(36).slice(2)}.cjs`);
    writeFileSync(
      script,
      `const behaviour = ${JSON.stringify(behaviour)};
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  const result = msg.method === 'initialize'
    ? { protocolVersion: 1, agentCapabilities: {} }
    : msg.method === 'session/new' ? { sessionId: 'acp-session' } : {};
  send({ jsonrpc: '2.0', id: msg.id, result });
  if (msg.method !== 'session/new') return;
  (behaviour.commandsAtMs ?? []).forEach((ms, i) =>
    setTimeout(() => send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'acp-session',
        update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'cmd-' + i }] },
      },
    }), ms));
  if (behaviour.helperPidFile) {
    const helper = require('node:child_process').spawn('sleep', ['30'], { stdio: 'ignore' });
    require('node:fs').writeFileSync(behaviour.helperPidFile, String(helper.pid));
  }
  if (behaviour.exitAfterSessionMs !== undefined)
    setTimeout(() => process.exit(0), behaviour.exitAfterSessionMs);
});
rl.on('close', () => process.exit(0));
setTimeout(() => process.exit(0), 10000);
`,
    );
    return `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`;
  }

  const access = (token: string, ms: number) => ({
    accessToken: token,
    expiresAt: Date.now() + ms,
    enrollmentId: 'e',
    refreshToken: `refresh-${token}`,
    key: null,
  });

  async function spawnWithHeldRenewal(command: string) {
    const { DeviceCredentials } = await import('../src/device-credentials.js');
    const { AgentProcess } = await import('../src/agent-process.js');
    const { send } = await connectedDaemon([]);
    send({ jsonrpc: '2.0', id: 1, result: registration });
    let release!: (value: unknown) => void;
    // Before the agent starts: access with little life left, as when a cached
    // token barely passed the renewal margin. Before dialing, after the
    // agent's bootstrap: a renewal that takes as long as the test says.
    const accessSpy = vi
      .spyOn(DeviceCredentials.prototype, 'access')
      .mockResolvedValueOnce(access('near-expiry', 61_000) as never)
      .mockImplementationOnce(
        () => new Promise((resolve) => (release = resolve)) as never,
      )
      .mockRejectedValue(new Error('no further renewal expected'));
    // Synthetic access carries no key; the proof's content is not under test.
    vi.spyOn(DeviceCredentials.prototype, 'helloAuth').mockImplementation(
      (granted) => ({
        scheme: 'es256-p256-v1',
        accessToken: granted.accessToken,
        signature: 'synthetic-signature',
      }),
    );
    const start = vi.spyOn(AgentProcess.prototype, 'start');
    send({
      jsonrpc: '2.0',
      id: 7,
      method: 'server/spawn',
      params: { sessionSpec: { command, cwd: home } },
    });
    // The agent started and bootstrapped; the renewal before dialing waits.
    await vi.waitFor(() => expect(accessSpy).toHaveBeenCalledTimes(2), {
      timeout: 5000,
    });
    expect(start).toHaveBeenCalledOnce();
    const agent = start.mock.contexts[0] as unknown as {
      running: boolean;
      write(message: unknown): boolean;
      listenerCount(event: string): number;
    };
    const sessionSockets = () =>
      sockets.filter((s) => new URL(s.url).searchParams.get('role') === 'session');
    expect(sessionSockets()).toHaveLength(0);
    return { accessSpy, agent, release, send, sessionSockets };
  }

  it('renews after a slow bootstrap before dialing, then signs the first hello with it', async () => {
    const { accessSpy, release, sessionSockets } = await spawnWithHeldRenewal(
      fakeAgent(),
    );
    // Nothing is dialed while the renewal is slow.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(sessionSockets()).toHaveLength(0);
    release(access('renewed', 900_000));
    await vi.waitFor(() => expect(sessionSockets()).toHaveLength(1));
    const session = sessionSockets()[0]!;
    session.readyState = 1;
    session.emit('open');
    session.emit(
      'message',
      Buffer.from(
        JSON.stringify({ jsonrpc: '2.0', method: 'agentlet/challenge', params: { nonce: 'n' } }),
      ),
      false,
    );
    const hello = () =>
      session.sent.map((m) => JSON.parse(m)).find((m) => m.method === 'agent/hello');
    await vi.waitFor(() => expect(hello()).toBeDefined());
    // The hello uses the renewed access; the open socket never renewed.
    expect(hello().params.auth.accessToken).toBe('renewed');
    expect(accessSpy).toHaveBeenCalledTimes(2);
  });

  it('frees the started agent when control is lost while renewing before the dial', { timeout: 15_000 }, async () => {
    const { agent, release, sessionSockets } = await spawnWithHeldRenewal(fakeAgent());
    sockets[0]!.close();
    release(access('renewed', 900_000));
    await vi.waitFor(() => expect(agent.running).toBe(false), { timeout: 8000 });
    expect(sessionSockets()).toHaveLength(0);
    expect(
      sockets.flatMap((s) => s.sent).some((m) => JSON.parse(m).id === 7),
    ).toBe(false);
    // The temporary output buffer and exit observer are detached.
    await vi.waitFor(() => expect(agent.listenerCount('message')).toBe(0));
    expect(agent.listenerCount('exit')).toBe(0);
  });

  it('answers on the same control when the agent exits while renewing before the dial', async () => {
    const { agent, release, sessionSockets } = await spawnWithHeldRenewal(
      fakeAgent({ exitAfterSessionMs: 500 }),
    );
    await vi.waitFor(() => expect(agent.running).toBe(false), { timeout: 5000 });
    release(access('renewed', 900_000));
    await vi.waitFor(() =>
      expect(
        sockets[0]!.sent.map((m) => JSON.parse(m)).find((m) => m.id === 7)?.error
          ?.message,
      ).toBe('The agent exited before its session connected.'),
    );
    expect(sessionSockets()).toHaveLength(0);
  });

  it('keeps the agent output from the renewal wait and replays it once, in order', { timeout: 15_000 }, async () => {
    // cmd-0 arrives while the renewal before dialing is held (after the
    // bootstrap's own 300 ms collection window); cmd-1 after the session's
    // relay is live.
    const { release, sessionSockets } = await spawnWithHeldRenewal(
      fakeAgent({ commandsAtMs: [800, 3500] }),
    );
    await new Promise((resolve) => setTimeout(resolve, 1300));
    release(access('renewed', 900_000));
    await vi.waitFor(() => expect(sessionSockets()).toHaveLength(1));
    const session = sessionSockets()[0]!;
    session.readyState = 1;
    session.emit('open');
    const deliver = (message: unknown) =>
      session.emit('message', Buffer.from(JSON.stringify(message)), false);
    deliver({ jsonrpc: '2.0', method: 'agentlet/challenge', params: { nonce: 'n' } });
    await vi.waitFor(() =>
      expect(session.sent.some((m) => JSON.parse(m).method === 'agent/hello')).toBe(true),
    );
    deliver({ jsonrpc: '2.0', id: 1, result: {} });
    const commands = () =>
      session.sent
        .map((m) => JSON.parse(m))
        .filter((m) => m.method === 'session/update')
        .map((m) => m.params.update.availableCommands[0].name);
    await vi.waitFor(() => expect(commands()).toEqual(['cmd-0', 'cmd-1']), {
      timeout: 5000,
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(commands()).toEqual(['cmd-0', 'cmd-1']);
  });

  it('does not promote an agent whose own process exited while a helper keeps its group alive', { timeout: 15_000 }, async () => {
    const helperPidFile = join(home, 'helper.pid');
    const { agent, release, sessionSockets } = await spawnWithHeldRenewal(
      fakeAgent({ helperPidFile, exitAfterSessionMs: 700 }),
    );
    await new Promise((resolve) => setTimeout(resolve, 1200));
    const helperPid = Number(readFileSync(helperPidFile, 'utf8'));
    // The boundary: the direct agent is gone, its process group is not.
    expect(agent.write({ jsonrpc: '2.0', method: 'ping' })).toBe(false);
    expect(agent.running).toBe(true);
    expect(() => process.kill(helperPid, 0)).not.toThrow();
    release(access('renewed', 900_000));
    await vi.waitFor(() =>
      expect(
        sockets[0]!.sent.map((m) => JSON.parse(m)).find((m) => m.id === 7)?.error
          ?.message,
      ).toBe('The agent exited before its session connected.'),
    );
    expect(sockets[0]!.sent.map((m) => JSON.parse(m)).some((m) => m.id === 7 && m.result)).toBe(false);
    expect(sessionSockets()).toHaveLength(0);
    // The whole group is cleaned and the temporary observers are detached.
    await vi.waitFor(() => expect(agent.running).toBe(false), { timeout: 8000 });
    expect(() => process.kill(helperPid, 0)).toThrow();
    expect(agent.listenerCount('message')).toBe(0);
    expect(agent.listenerCount('exit')).toBe(0);
  });
});

describe('first session hello', () => {
  it('signs with the access prepared before dialing instead of renewing in the hello clock', async () => {
    const { WsClient } = await import('../src/ws-client.js');
    const prepared = {
      accessToken: 'prepared-access',
      expiresAt: Date.now() + 120_000,
      enrollmentId: 'e',
      refreshToken: 'r',
      key: null,
    };
    const credentials = {
      access: vi.fn(async () => {
        throw new Error('must not renew inside the hello clock');
      }),
      helloAuth: vi.fn((access: { accessToken: string }) => ({
        scheme: 'es256-p256-v1',
        accessToken: access.accessToken,
        signature: 'sig',
      })),
      refused: vi.fn(),
    };
    const client = new WsClient({
      serverUrl: 'ws://127.0.0.1:3001/api/acp/agent',
      token: '',
      credentials: credentials as never,
      access: prepared as never,
      sessionId: 'session-1',
      role: 'session',
      agentletId: AGENTLET_ID,
      agent: { command: 'x', pid: 1, cwd: '/' },
      capabilities: { autoRestart: false, bufferLimit: 1 },
      heartbeatInterval: 0,
      allowInsecure: true,
    });
    client.connect();
    const socket = sockets.at(-1)!;
    socket.readyState = 1;
    socket.emit('open');
    socket.emit(
      'message',
      Buffer.from(
        JSON.stringify({ jsonrpc: '2.0', method: 'agentlet/challenge', params: { nonce: 'n' } }),
      ),
      false,
    );
    await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
    expect(JSON.parse(socket.sent[0]!).params.auth.accessToken).toBe('prepared-access');
    expect(credentials.access).not.toHaveBeenCalled();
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
