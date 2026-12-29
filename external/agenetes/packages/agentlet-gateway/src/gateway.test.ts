import { createServer, type Server } from 'node:http';

import {
  AgentletMethods,
  AgentMethods,
  PROTOCOL_VERSION,
  ServerMethods,
  type AgentHelloParams,
  type AgentletHelloParams,
  type JsonRpcMessage,
} from '@agentlet/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';

import { AgentletGateway } from './gateway.js';

import type { AgentletGatewayLogger, AgentletGatewayOptions } from './types.js';

interface Harness {
  gateway: AgentletGateway;
  server: Server;
  url: string;
}

interface Client {
  socket: WebSocket;
  messages: JsonRpcMessage[];
}

const harnesses: Harness[] = [];
const clients: Client[] = [];

async function waitUntil(
  predicate: () => boolean,
  timeout = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function startHarness(
  overrides: Partial<AgentletGatewayOptions> = {},
): Promise<Harness> {
  const tokens = new Map([
    ['machine-a', 'token-a'],
    ['machine-b', 'token-b'],
  ]);
  const gateway = new AgentletGateway({
    authenticateAgentlet: (agentletId, token) => {
      if (tokens.get(agentletId) !== token) {
        throw new Error('Invalid daemon credential');
      }
      return { metadata: { agentletId } };
    },
    ...overrides,
  });
  const server = createServer();
  server.on('upgrade', (request, socket, head) => {
    gateway.handleUpgrade(request, socket, head);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  const harness = { gateway, server, url: `ws://127.0.0.1:${port}` };
  harnesses.push(harness);
  return harness;
}

async function connect(
  url: string,
  options: {
    role: 'agentlet' | 'session';
    queryId: string;
    token: string;
    hello: JsonRpcMessage;
  },
): Promise<Client> {
  const socket = new WebSocket(
    `${url}?role=${options.role}&id=${encodeURIComponent(options.queryId)}&token=${encodeURIComponent(options.token)}`,
  );
  const client = { socket, messages: [] as JsonRpcMessage[] };
  clients.push(client);
  socket.on('message', (data) => {
    client.messages.push(JSON.parse(data.toString()) as JsonRpcMessage);
  });
  await new Promise<void>((resolve) => socket.once('open', resolve));
  socket.send(JSON.stringify(options.hello));
  await waitUntil(() =>
    client.messages.some((message) => 'id' in message && message.id === 1),
  );
  return client;
}

function agentletHello(agentletId: string): JsonRpcMessage {
  const params: AgentletHelloParams = {
    agentletId,
    agentletProfile: {
      bridge: { name: 'agentlet', version: PROTOCOL_VERSION },
      machine: { hostname: agentletId, platform: process.platform },
      capabilities: {
        autoRestart: true,
        bufferLimit: 1000,
        maxAgents: 10,
        harnessDiscovery: { version: 2 },
      },
    },
  };
  return {
    jsonrpc: '2.0',
    method: AgentletMethods.HELLO,
    id: 1,
    params: params as unknown as Record<string, unknown>,
  };
}

function sessionHello(
  agentletId: string,
  nativeSessionId: string,
): JsonRpcMessage {
  const params: AgentHelloParams = {
    sessionId: nativeSessionId,
    sessionProfile: {
      agentletId,
      bridge: { name: 'agentlet', version: PROTOCOL_VERSION },
      agent: { command: 'mock-agent', pid: 123, cwd: process.cwd() },
      session: {
        supportsLoad: false,
        supportsResume: false,
        initializeResult: { agentInfo: { name: 'mock-agent' } },
        newSessionResult: { sessionId: nativeSessionId },
      },
      capabilities: { autoRestart: false, bufferLimit: 1000 },
    },
  };
  return {
    jsonrpc: '2.0',
    method: AgentMethods.HELLO,
    id: 1,
    params: params as unknown as Record<string, unknown>,
  };
}

afterEach(async () => {
  for (const client of clients.splice(0)) {
    if (
      client.socket.readyState === WebSocket.OPEN ||
      client.socket.readyState === WebSocket.CONNECTING
    ) {
      client.socket.close();
    }
  }
  for (const harness of harnesses.splice(0)) {
    harness.gateway.close();
    await new Promise<void>((resolve) => harness.server.close(() => resolve()));
  }
});

describe('AgentletGateway', () => {
  it.each([
    { enabled: false, query: 'auth=v2' },
    { enabled: true, query: 'auth=v2&token=' },
    { enabled: true, query: 'auth=unknown' },
  ])(
    'refuses unsupported auth without issuing a challenge ($query, enabled=$enabled)',
    async ({ enabled, query }) => {
      const authenticateAgentlet = vi.fn(() => ({}));
      const { url } = await startHarness({
        enableDeviceEnrollment: enabled,
        authenticateAgentlet,
      });
      const socket = new WebSocket(url + '?' + query);
      const messages: JsonRpcMessage[] = [];
      clients.push({ socket, messages });
      socket.on('message', (data) =>
        messages.push(JSON.parse(data.toString())),
      );
      await new Promise((resolve) => socket.once('close', resolve));
      expect(messages).toHaveLength(1);
      expect(messages[0]).toHaveProperty(
        'error.message',
        'Unsupported Agentlet authentication',
      );
      expect(authenticateAgentlet).not.toHaveBeenCalled();
    },
  );

  it('rejects structured launch before sending to a daemon without the versioned transport capability', async () => {
    const { gateway, url } = await startHarness();
    const client = await connect(url, {
      role: 'agentlet',
      queryId: 'machine-a',
      token: 'token-a',
      hello: agentletHello('machine-a'),
    });
    await expect(
      gateway.spawnOnAgentlet('machine-a', {
        appId: 'typed',
        sessionSpec: { launch: { kind: 'acp-harness', harnessId: 'copilot' } },
      }),
    ).rejects.toMatchObject({ code: 'harness_launch_unsupported' });
    expect(
      client.messages.some(
        (message) =>
          'method' in message && message.method === ServerMethods.SPAWN,
      ),
    ).toBe(false);
  });

  it('routes structured launch unchanged only to a capable target daemon', async () => {
    const { gateway, url } = await startHarness();
    const hello = agentletHello('machine-a');
    if ('params' in hello) {
      (
        hello.params as unknown as AgentletHelloParams
      ).agentletProfile.capabilities.harnessLaunch = { version: 2 };
    }
    const client = await connect(url, {
      role: 'agentlet',
      queryId: 'machine-a',
      token: 'token-a',
      hello,
    });
    const params = {
      appId: 'typed',
      sessionSpec: {
        launch: {
          kind: 'acp-harness' as const,
          harnessId: 'copilot',
          options: { autoApprove: true },
        },
      },
    };
    const result = {
      sessionId: 'typed-session',
      pid: 456,
      launchPlan: {
        version: 1,
        executable: 'copilot',
        argv: ['--acp', '--allow-all'],
        env: {},
      },
    };
    client.socket.on('message', (data) => {
      const message = JSON.parse(data.toString()) as JsonRpcMessage;
      if (
        'method' in message &&
        message.method === ServerMethods.SPAWN &&
        'id' in message
      ) {
        expect(message.params).toEqual(params);
        client.socket.send(
          JSON.stringify({ jsonrpc: '2.0', id: message.id, result }),
        );
      }
    });
    await expect(gateway.spawnOnAgentlet('machine-a', params)).resolves.toEqual(
      result,
    );
  });

  it('surfaces session WebSocket closure as a connection lifecycle event', async () => {
    const { gateway, url } = await startHarness();
    const client = await connect(url, {
      role: 'session',
      queryId: 'session-close',
      token: 'token-a',
      hello: sessionHello('machine-a', 'session-close'),
    });
    const connection = gateway.getSession('machine-a', 'session-close');
    expect(connection).toBeDefined();
    const onLifecycle = vi.fn();
    connection?.onLifecycle(onLifecycle);

    client.socket.close();

    await waitUntil(() => onLifecycle.mock.calls.length > 0);
    expect(onLifecycle).toHaveBeenCalledWith({
      type: 'agent/disconnected',
      reason: 'websocket_closed',
    });
  });

  it('rejects malformed JSON-RPC without registering a connection', async () => {
    const { gateway, url } = await startHarness();
    const socket = new WebSocket(
      `${url}?role=agentlet&id=machine-a&token=token-a`,
    );
    clients.push({ socket, messages: [] });
    await new Promise<void>((resolve) => socket.once('open', resolve));
    const closed = new Promise<number>((resolve) =>
      socket.once('close', resolve),
    );

    socket.send('null');

    await expect(closed).resolves.toBe(4001);
    expect(gateway.connectionCount).toBe(0);
  });

  it('does not register a connection when authentication finishes after close', async () => {
    let finishAuthentication:
      | ((value: { metadata: Record<string, unknown> }) => void)
      | undefined;
    const authentication = new Promise<{
      metadata: Record<string, unknown>;
    }>((resolve) => {
      finishAuthentication = resolve;
    });
    const { gateway, url } = await startHarness({
      authenticateAgentlet: () => authentication,
    });
    const socket = new WebSocket(
      `${url}?role=agentlet&id=machine-a&token=token-a`,
    );
    clients.push({ socket, messages: [] });
    await new Promise<void>((resolve) => socket.once('open', resolve));
    socket.send(JSON.stringify(agentletHello('machine-a')));
    socket.close();
    await new Promise<void>((resolve) => socket.once('close', () => resolve()));

    finishAuthentication?.({ metadata: { agentletId: 'machine-a' } });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(gateway.getAgentlet('machine-a')).toBeUndefined();
  });

  it('closes sockets that are still awaiting authentication on shutdown', async () => {
    const authentication = new Promise<{
      metadata: Record<string, unknown>;
    }>(() => {});
    const { gateway, url } = await startHarness({
      authenticateAgentlet: () => authentication,
    });
    const socket = new WebSocket(
      `${url}?role=agentlet&id=machine-a&token=token-a`,
    );
    clients.push({ socket, messages: [] });
    await new Promise<void>((resolve) => socket.once('open', resolve));
    socket.send(JSON.stringify(agentletHello('machine-a')));
    const closed = new Promise<number>((resolve) =>
      socket.once('close', resolve),
    );

    gateway.close();

    await expect(closed).resolves.toBe(1001);
    expect(gateway.connectionCount).toBe(0);
  });

  it('keeps a successful handshake when a lifecycle callback throws', async () => {
    const logger: AgentletGatewayLogger = {
      info: vi.fn(),
      warn: vi.fn(),
    };
    const { gateway, url } = await startHarness({
      logger,
      onConnection: () => {
        throw new Error('observer failed');
      },
    });

    const client = await connect(url, {
      role: 'agentlet',
      queryId: 'machine-a',
      token: 'token-a',
      hello: agentletHello('machine-a'),
    });

    expect(client.messages[0]).toMatchObject({
      result: { agentletId: 'machine-a', status: 'registered' },
    });
    expect(gateway.getAgentlet('machine-a')?.status).toBe('connected');
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        callback: 'onConnection',
        error: 'observer failed',
      }),
      'Agentlet Gateway lifecycle callback failed',
    );
  });

  it('returns a rejected Promise when the selected daemon is unavailable', async () => {
    const { gateway } = await startHarness();

    await expect(
      gateway.spawnOnAgentlet('missing', {
        appId: 'thread-a',
        sessionSpec: { command: 'mock-agent' },
      }),
    ).rejects.toThrow('Agentlet not found or disconnected: missing');
    expect(() =>
      gateway.sendResource('missing', {
        destination: '/tmp/resource',
        content: 'content',
      }),
    ).not.toThrow();
  });

  it('allows spawn bootstrap to outlive the ordinary control timeout', async () => {
    const { gateway, url } = await startHarness({
      controlRequestTimeout: 20,
      spawnRequestTimeout: 200,
    });
    const agentlet = await connect(url, {
      role: 'agentlet',
      queryId: 'machine-a',
      token: 'token-a',
      hello: agentletHello('machine-a'),
    });
    agentlet.socket.on('message', (data) => {
      const message = JSON.parse(data.toString()) as JsonRpcMessage;
      if (
        'method' in message &&
        message.method === ServerMethods.SPAWN &&
        'id' in message
      ) {
        setTimeout(() => {
          agentlet.socket.send(
            JSON.stringify({
              jsonrpc: '2.0',
              id: message.id,
              result: { sessionId: 'slow-bootstrap', pid: 456 },
            }),
          );
        }, 50);
      }
    });

    await expect(
      gateway.spawnOnAgentlet('machine-a', {
        appId: 'thread-a',
        sessionSpec: { command: 'mock-agent' },
      }),
    ).resolves.toEqual({ sessionId: 'slow-bootstrap', pid: 456 });
  });

  it('keys equal native session IDs independently per daemon', async () => {
    const { gateway, url } = await startHarness();

    await connect(url, {
      role: 'session',
      queryId: 'shared-session',
      token: 'token-a',
      hello: sessionHello('machine-a', 'shared-session'),
    });
    await connect(url, {
      role: 'session',
      queryId: 'shared-session',
      token: 'token-b',
      hello: sessionHello('machine-b', 'shared-session'),
    });

    expect(gateway.getSession('machine-a', 'shared-session')).toMatchObject({
      agentletId: 'machine-a',
      sessionId: 'shared-session',
    });
    expect(gateway.getSession('machine-b', 'shared-session')).toMatchObject({
      agentletId: 'machine-b',
      sessionId: 'shared-session',
    });
    expect(gateway.getSessions()).toHaveLength(2);
  });

  it('authenticates sessions without requiring a live control connection', async () => {
    const { gateway, url } = await startHarness();

    const client = await connect(url, {
      role: 'session',
      queryId: 'native-a',
      token: 'token-a',
      hello: sessionHello('machine-a', 'native-a'),
    });

    expect(client.messages[0]).toMatchObject({
      result: { sessionId: 'native-a', status: 'connected' },
    });
    expect(gateway.getAgentlet('machine-a')).toBeUndefined();
    expect(
      gateway.getSession('machine-a', 'native-a')?.sessionProfile,
    ).toMatchObject({
      agentletId: 'machine-a',
      agent: { command: 'mock-agent' },
    });
  });

  it('rejects a live duplicate identity and permits reconnect after disconnect', async () => {
    const onReconnection = vi.fn();
    const { gateway, url } = await startHarness({ onReconnection });
    const first = await connect(url, {
      role: 'agentlet',
      queryId: 'machine-a',
      token: 'token-a',
      hello: agentletHello('machine-a'),
    });

    const duplicate = await connect(url, {
      role: 'agentlet',
      queryId: 'machine-a',
      token: 'token-a',
      hello: agentletHello('machine-a'),
    });
    expect(duplicate.messages[0]).toMatchObject({
      error: {
        code: -32600,
        message:
          'Agentlet ID "machine-a" is already connected. Retry with --agentlet-id <unique-id>.',
      },
    });
    expect(first.socket.readyState).toBe(WebSocket.OPEN);
    expect(onReconnection).not.toHaveBeenCalled();
    expect(gateway.getAgentlet('machine-a')?.status).toBe('connected');

    first.socket.close();
    await waitUntil(
      () => gateway.getAgentlet('machine-a')?.status === 'disconnected',
    );
    await connect(url, {
      role: 'agentlet',
      queryId: 'machine-a',
      token: 'token-a',
      hello: agentletHello('machine-a'),
    });
    expect(onReconnection).toHaveBeenCalledOnce();
    expect(gateway.getAgentlet('machine-a')?.status).toBe('connected');

    const rejected = await connect(url, {
      role: 'agentlet',
      queryId: 'machine-a',
      token: 'token-b',
      hello: agentletHello('machine-a'),
    });
    expect(rejected.messages[0]).toMatchObject({
      error: {
        code: -32001,
        message: 'Invalid daemon credential',
      },
    });
  });

  it('keeps session connections alive when control disconnects', async () => {
    const { gateway, url } = await startHarness();
    const control = await connect(url, {
      role: 'agentlet',
      queryId: 'machine-a',
      token: 'token-a',
      hello: agentletHello('machine-a'),
    });
    await connect(url, {
      role: 'session',
      queryId: 'native-a',
      token: 'token-a',
      hello: sessionHello('machine-a', 'native-a'),
    });

    control.socket.close();
    await waitUntil(
      () => gateway.getAgentlet('machine-a')?.status === 'disconnected',
    );
    expect(gateway.getSession('machine-a', 'native-a')?.status).toBe(
      'connected',
    );
  });

  it('rejects disconnected session sends without replaying them after recovery', async () => {
    const { gateway, url } = await startHarness();
    const first = await connect(url, {
      role: 'session',
      queryId: 'native-a',
      token: 'token-a',
      hello: sessionHello('machine-a', 'native-a'),
    });
    first.socket.close();
    await waitUntil(
      () =>
        gateway.getSession('machine-a', 'native-a')?.status === 'disconnected',
    );

    expect(() =>
      gateway.getSession('machine-a', 'native-a')?.send({
        jsonrpc: '2.0',
        method: 'session/prompt',
        id: 42,
        params: {},
      }),
    ).toThrow('disconnected');
    const second = await connect(url, {
      role: 'session',
      queryId: 'native-a',
      token: 'token-a',
      hello: sessionHello('machine-a', 'native-a'),
    });
    expect(
      second.messages.some(
        (message) =>
          'method' in message && message.method === ServerMethods.REPLAY,
      ),
    ).toBe(false);
    gateway.getSession('machine-a', 'native-a')?.send({
      jsonrpc: '2.0',
      method: 'session/prompt',
      id: 43,
      params: {},
    });
    await waitUntil(() =>
      second.messages.some((m) => 'id' in m && m.id === 43),
    );
  });

  it.each([AgentMethods.EXITED, AgentMethods.SUSPENDED, AgentMethods.GOODBYE])(
    'invalidates a session immediately on %s, including before client attachment',
    async (method) => {
      const { gateway, url } = await startHarness();
      const client = await connect(url, {
        role: 'session',
        queryId: 'native-terminal',
        token: 'token-a',
        hello: sessionHello('machine-a', 'native-terminal'),
      });
      const connection = gateway.getSession('machine-a', 'native-terminal');
      if (!connection) throw new Error('Missing test session');
      client.socket.send(
        JSON.stringify({ jsonrpc: '2.0', method, params: {} }),
      );
      await waitUntil(() => connection.status === 'disconnected');
      expect(connection.sessionProfile).toBeUndefined();
      expect(() =>
        connection.send({ jsonrpc: '2.0', method: 'session/prompt', id: 2 }),
      ).toThrow('disconnected');
      const lateListener = vi.fn();
      connection.onLifecycle(lateListener);
      expect(lateListener).toHaveBeenCalledWith({
        type: 'agent/disconnected',
        reason: 'connection_closed',
      });
    },
  );

  it('preserves control-channel buffering across machine reconnection', async () => {
    const { gateway, url } = await startHarness();
    const first = await connect(url, {
      role: 'agentlet',
      queryId: 'machine-a',
      token: 'token-a',
      hello: agentletHello('machine-a'),
    });
    first.socket.close();
    await waitUntil(
      () => gateway.getAgentlet('machine-a')?.status === 'disconnected',
    );
    gateway.getAgentlet('machine-a')?.send({
      jsonrpc: '2.0',
      method: ServerMethods.LIST,
      id: 42,
    });
    const second = await connect(url, {
      role: 'agentlet',
      queryId: 'machine-a',
      token: 'token-a',
      hello: agentletHello('machine-a'),
    });
    await waitUntil(() =>
      second.messages.some(
        (m) => 'method' in m && m.method === ServerMethods.REPLAY,
      ),
    );
  });

  it('buffers replacement-session updates for the new client, not the closed client', async () => {
    const logger: AgentletGatewayLogger = { info: vi.fn(), warn: vi.fn() };
    const { gateway, url } = await startHarness({
      inboundPreAttachBufferLimit: 1,
      logger,
    });
    const first = await connect(url, {
      role: 'session',
      queryId: 'native-replaced',
      token: 'token-a',
      hello: sessionHello('machine-a', 'native-replaced'),
    });
    const oldHandler = vi.fn();
    gateway.getSession('machine-a', 'native-replaced')?.onMessage(oldHandler);
    first.socket.close();
    await waitUntil(
      () =>
        gateway.getSession('machine-a', 'native-replaced')?.status ===
        'disconnected',
    );
    const second = await connect(url, {
      role: 'session',
      queryId: 'native-replaced',
      token: 'token-a',
      hello: sessionHello('machine-a', 'native-replaced'),
    });
    for (const sequence of [1, 2])
      second.socket.send(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sequence },
        }),
      );
    await waitUntil(() => vi.mocked(logger.warn).mock.calls.length === 1);
    const newHandler = vi.fn();
    gateway.getSession('machine-a', 'native-replaced')?.onMessage(newHandler);
    expect(newHandler).toHaveBeenCalledWith(
      expect.objectContaining({ params: { sequence: 2 } }),
    );
    expect(oldHandler).not.toHaveBeenCalled();
  });

  it('drains the bounded pre-attach buffer once in arrival order', async () => {
    const logger: AgentletGatewayLogger = {
      info: vi.fn(),
      warn: vi.fn(),
    };
    const { gateway, url } = await startHarness({
      inboundPreAttachBufferLimit: 2,
      logger,
    });
    const client = await connect(url, {
      role: 'session',
      queryId: 'native-a',
      token: 'token-a',
      hello: sessionHello('machine-a', 'native-a'),
    });
    for (const id of [1, 2, 3]) {
      client.socket.send(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sequence: id },
        }),
      );
    }
    await waitUntil(() => vi.mocked(logger.warn).mock.calls.length === 1);

    const received: JsonRpcMessage[] = [];
    gateway
      .getSession('machine-a', 'native-a')
      ?.onMessage((message) => received.push(message));
    expect(received).toMatchObject([
      { params: { sequence: 2 } },
      { params: { sequence: 3 } },
    ]);
    expect(logger.warn).toHaveBeenCalledOnce();

    const secondHandler = vi.fn();
    gateway.getSession('machine-a', 'native-a')?.onMessage(secondHandler);
    expect(secondHandler).not.toHaveBeenCalled();
  });

  it('routes control RPCs to the explicitly selected daemon', async () => {
    const { gateway, url } = await startHarness();
    const machinesChanged = vi.fn();
    gateway.onAgentletsChanged(machinesChanged);
    const machineA = await connect(url, {
      role: 'agentlet',
      queryId: 'machine-a',
      token: 'token-a',
      hello: agentletHello('machine-a'),
    });
    await connect(url, {
      role: 'agentlet',
      queryId: 'machine-b',
      token: 'token-b',
      hello: agentletHello('machine-b'),
    });
    expect(gateway.getAgentlets().map(({ agentletId }) => agentletId)).toEqual([
      'machine-a',
      'machine-b',
    ]);
    expect(machinesChanged).toHaveBeenCalledTimes(2);
    machineA.socket.on('message', (data) => {
      const message = JSON.parse(data.toString()) as JsonRpcMessage;
      if (
        'method' in message &&
        message.method === ServerMethods.SPAWN &&
        'id' in message
      ) {
        machineA.socket.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id: message.id,
            result: { sessionId: 'native-a', pid: 456 },
          }),
        );
      }
      if (
        'method' in message &&
        message.method === ServerMethods.DISCOVER_HARNESSES &&
        'id' in message
      ) {
        machineA.socket.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id: message.id,
            result: { harnesses: [] },
          }),
        );
      }
    });

    await expect(
      gateway.spawnOnAgentlet('machine-a', {
        appId: 'thread-a',
        sessionSpec: { command: 'mock-agent' },
      }),
    ).resolves.toEqual({ sessionId: 'native-a', pid: 456 });

    await expect(
      gateway.discoverHarnesses('machine-a', { prepareWorkspaces: true }),
    ).resolves.toEqual({ harnesses: [] });
  });

  it('emits only machine connection events, including reconnect, and unsubscribes', async () => {
    const { gateway, url } = await startHarness();
    const changed = vi.fn();
    const unsubscribe = gateway.onAgentletsChanged(changed);
    const first = await connect(url, {
      role: 'agentlet',
      queryId: 'machine-a',
      token: 'token-a',
      hello: agentletHello('machine-a'),
    });
    const session = await connect(url, {
      role: 'session',
      queryId: 'session-a',
      token: 'token-a',
      hello: sessionHello('machine-a', 'session-a'),
    });
    session.socket.close();
    await waitUntil(
      () =>
        gateway.getSession('machine-a', 'session-a')?.status === 'disconnected',
    );
    expect(changed).toHaveBeenCalledTimes(1);
    first.socket.close();
    await waitUntil(
      () => gateway.getAgentlet('machine-a')?.status === 'disconnected',
    );
    const replacement = await connect(url, {
      role: 'agentlet',
      queryId: 'machine-a',
      token: 'token-a',
      hello: agentletHello('machine-a'),
    });
    expect(changed.mock.calls).toEqual([
      [{ agentletId: 'machine-a', status: 'connected' }],
      [{ agentletId: 'machine-a', status: 'disconnected' }],
      [{ agentletId: 'machine-a', status: 'connected' }],
    ]);
    replacement.socket.close();
    await waitUntil(() => changed.mock.calls.length === 4);
    expect(changed).toHaveBeenLastCalledWith({
      agentletId: 'machine-a',
      status: 'disconnected',
    });
    unsubscribe();
    await connect(url, {
      role: 'agentlet',
      queryId: 'machine-a',
      token: 'token-a',
      hello: agentletHello('machine-a'),
    });
    expect(changed).toHaveBeenCalledTimes(4);
  });

  it('disconnects an Agentlet that stops answering heartbeats', async () => {
    const { gateway, url } = await startHarness({ heartbeatInterval: 20 });
    const changed = vi.fn();
    gateway.onAgentletsChanged(changed);
    const client = await connect(url, {
      role: 'agentlet',
      queryId: 'machine-a',
      token: 'token-a',
      hello: agentletHello('machine-a'),
    });

    client.socket.pause();
    await waitUntil(
      () => gateway.getAgentlet('machine-a')?.status === 'disconnected',
    );
    client.socket.resume();

    expect(changed).toHaveBeenLastCalledWith({
      agentletId: 'machine-a',
      status: 'disconnected',
    });
    expect(gateway.getAgentlets({ status: 'connected' })).toEqual([]);
  });

  it('keeps an Agentlet that cannot answer yet but says it is still receiving', async () => {
    // A slow link delivering a large frame: the pong is stuck behind the
    // frame, and the Agentlet pings for as long as bytes keep arriving.
    const { gateway, url } = await startHarness({ heartbeatInterval: 20 });
    const client = await connect(url, {
      role: 'agentlet',
      queryId: 'machine-a',
      token: 'token-a',
      hello: agentletHello('machine-a'),
    });

    client.socket.pause();
    const reporting = setInterval(() => client.socket.ping(), 5);
    try {
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(gateway.getAgentlet('machine-a')?.status).toBe('connected');
    } finally {
      clearInterval(reporting);
    }
    // Once the bytes stop arriving, the missing pong counts again.
    await waitUntil(
      () => gateway.getAgentlet('machine-a')?.status === 'disconnected',
    );
    client.socket.resume();
  });

  it('keeps an Agentlet connected while it answers heartbeats', async () => {
    const { gateway, url } = await startHarness({ heartbeatInterval: 20 });
    await connect(url, {
      role: 'agentlet',
      queryId: 'machine-a',
      token: 'token-a',
      hello: agentletHello('machine-a'),
    });

    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(gateway.getAgentlet('machine-a')?.status).toBe('connected');
  });

  it('fails discovery for disconnected and unsupported targets without fallback', async () => {
    const { gateway, url } = await startHarness();
    await expect(
      gateway.discoverHarnesses('machine-a', {}),
    ).rejects.toMatchObject({ code: 'agentlet_disconnected' });
    const hello = agentletHello('machine-a');
    if ('params' in hello) {
      const params = hello.params as unknown as AgentletHelloParams;
      delete params.agentletProfile.capabilities.harnessDiscovery;
    }
    await connect(url, {
      role: 'agentlet',
      queryId: 'machine-a',
      token: 'token-a',
      hello,
    });

    await expect(
      gateway.discoverHarnesses('machine-a', {}),
    ).rejects.toMatchObject({ code: 'harness_discovery_unsupported' });
  });

  it('rejects stale pending RPCs on disconnect and routes replies after reconnect', async () => {
    const { gateway, url } = await startHarness();
    const first = await connect(url, {
      role: 'agentlet',
      queryId: 'machine-a',
      token: 'token-a',
      hello: agentletHello('machine-a'),
    });
    const pending = gateway.discoverHarnesses('machine-a', {});
    const rejected = expect(pending).rejects.toMatchObject({
      code: 'agentlet_disconnected',
    });
    await waitUntil(() =>
      first.messages.some(
        (message) =>
          'method' in message &&
          message.method === ServerMethods.DISCOVER_HARNESSES,
      ),
    );
    first.socket.close();
    await rejected;
    const replacement = await connect(url, {
      role: 'agentlet',
      queryId: 'machine-a',
      token: 'token-a',
      hello: agentletHello('machine-a'),
    });
    replacement.socket.on('message', (data) => {
      const message = JSON.parse(data.toString()) as JsonRpcMessage;
      if (
        'method' in message &&
        'id' in message &&
        message.method === ServerMethods.DISCOVER_HARNESSES
      ) {
        replacement.socket.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id: message.id,
            result: { harnesses: [] },
          }),
        );
      }
    });
    await expect(gateway.discoverHarnesses('machine-a', {})).resolves.toEqual({
      harnesses: [],
    });
  });

  it('rejects pending RPCs and emits disconnection when the host closes machine control', async () => {
    const { gateway, url } = await startHarness();
    const changed = vi.fn();
    gateway.onAgentletsChanged(changed);
    const client = await connect(url, {
      role: 'agentlet',
      queryId: 'machine-a',
      token: 'token-a',
      hello: agentletHello('machine-a'),
    });
    const rejected = expect(
      gateway.discoverHarnesses('machine-a', {}),
    ).rejects.toMatchObject({ code: 'agentlet_disconnected' });
    await waitUntil(() =>
      client.messages.some(
        (message) =>
          'method' in message &&
          message.method === ServerMethods.DISCOVER_HARNESSES,
      ),
    );
    gateway.getAgentlet('machine-a')?.disconnect('host_requested');
    await rejected;
    expect(changed).toHaveBeenLastCalledWith({
      agentletId: 'machine-a',
      status: 'disconnected',
    });
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it('validates discovery responses at the transport boundary', async () => {
    const { gateway, url } = await startHarness();
    const client = await connect(url, {
      role: 'agentlet',
      queryId: 'machine-a',
      token: 'token-a',
      hello: agentletHello('machine-a'),
    });
    client.socket.on('message', (data) => {
      const message = JSON.parse(data.toString()) as JsonRpcMessage;
      if ('method' in message && 'id' in message) {
        client.socket.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id: message.id,
            result: { harnesses: [{ id: 'malformed' }] },
          }),
        );
      }
    });
    await expect(
      gateway.discoverHarnesses('machine-a', {}),
    ).rejects.toMatchObject({ code: 'invalid_harness_discovery_response' });
  });

  it('rejects non-positive buffer limits', () => {
    expect(
      () =>
        new AgentletGateway({
          authenticateAgentlet: () => ({}),
          inboundPreAttachBufferLimit: 0,
        }),
    ).toThrow('inboundPreAttachBufferLimit must be a positive integer');
    expect(
      () =>
        new AgentletGateway({
          authenticateAgentlet: () => ({}),
          heartbeatInterval: 0,
        }),
    ).toThrow('heartbeatInterval must be a positive integer');
  });
});
