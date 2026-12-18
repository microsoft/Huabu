import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Agentlet } from '../src/agentlet.js';
import { AgentProcess } from '../src/agent-process.js';
import { Logger } from '../src/logger.js';
import { Relay } from '../src/relay.js';
import { WsClient } from '../src/ws-client.js';

const agents: AgentProcess[] = [];
const requests: { method: string; params?: Record<string, unknown> }[] = [];
let live: WeakMap<AgentProcess, boolean>;

function fixture(maxAgents = 1) {
  const logger = new Logger('error');
  const daemon = new Agentlet(
    {
      server: 'ws://127.0.0.1:1',
      token: 'test-token',
      agentletId: 'reserved-test',
      allowInsecure: true,
      reconnectMax: 1,
      bufferLimit: 10,
      heartbeat: 0,
      logLevel: 'error',
      maxAgents,
    },
    logger,
  );
  const responses = vi.fn();
  Reflect.set(daemon, 'sendDaemonResponse', responses);
  return { daemon, responses };
}

async function spawn(
  daemon: Agentlet,
  id: number,
  extra: Record<string, unknown> = {},
  sessionSpec: Record<string, unknown> = {},
): Promise<void> {
  const method: unknown = Reflect.get(daemon, 'handleSpawn');
  if (typeof method !== 'function') throw new Error('Missing handleSpawn');
  const operation = Reflect.apply(method, daemon, [
    id,
    {
      appId: `app-${id}`,
      sessionSpec: { command: 'test-agent-not-executed', ...sessionSpec },
      ...extra,
    },
  ]) as Promise<void>;
  await vi.advanceTimersByTimeAsync(300);
  await operation;
}

beforeEach(() => {
  agents.length = 0;
  requests.length = 0;
  live = new WeakMap();
  vi.useFakeTimers();
  vi.spyOn(AgentProcess.prototype, 'start').mockImplementation(function (
    this: AgentProcess,
  ) {
    agents.push(this);
    live.set(this, true);
  });
  vi.spyOn(AgentProcess.prototype, 'running', 'get').mockImplementation(
    function (this: AgentProcess) {
      return live.get(this) ?? false;
    },
  );
  vi.spyOn(AgentProcess.prototype, 'write').mockImplementation(function (
    this: AgentProcess,
    message: unknown,
  ) {
    const request = message as {
      id: number;
      method: string;
      params?: Record<string, unknown>;
    };
    requests.push({ method: request.method, params: request.params });
    queueMicrotask(() =>
      this.emit('message', {
        jsonrpc: '2.0',
        id: request.id,
        result:
          request.method === 'initialize'
            ? { protocolVersion: 1, agentCapabilities: {} }
            : { sessionId: `session-${agents.indexOf(this)}` },
      }),
    );
    return true;
  });
  vi.spyOn(WsClient.prototype, 'connect').mockImplementation(function (
    this: WsClient,
  ) {
    this.emit('handshake_ok', { sessionId: 'test-session' });
  });
  vi.spyOn(Relay.prototype, 'start').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('reserved spawns', () => {
  it('refuses an ordinary spawn once maxAgents is reached', async () => {
    const { daemon, responses } = fixture(1);
    await spawn(daemon, 1);
    await spawn(daemon, 2);
    expect(agents).toHaveLength(1);
    expect(responses).toHaveBeenLastCalledWith(
      2,
      undefined,
      expect.objectContaining({
        data: expect.objectContaining({ code: 'capacity_exhausted' }),
      }),
    );
  });

  it('accepts a reserved spawn at maxAgents and does not count it', async () => {
    const { daemon } = fixture(1);
    await spawn(daemon, 1, { reserved: true });
    await spawn(daemon, 2, { reserved: true });
    // Reserved agents take no capacity, so an ordinary one still fits.
    await spawn(daemon, 3);
    expect(agents).toHaveLength(3);
  });

  it('rejects a reserved flag that is not a boolean', async () => {
    const { daemon, responses } = fixture(1);
    await spawn(daemon, 1, { reserved: 'yes' });
    expect(agents).toHaveLength(0);
    expect(responses).toHaveBeenLastCalledWith(
      1,
      undefined,
      expect.objectContaining({ code: -32602, message: 'Invalid reserved' }),
    );
  });
});

describe('sessionNewMeta', () => {
  it('is sent as _meta of session/new', async () => {
    const { daemon } = fixture(2);
    const meta = { systemPrompt: 'route', claudeCode: { options: { tools: [] } } };
    await spawn(daemon, 1, {}, { sessionNewMeta: meta });
    const created = requests.find((request) => request.method === 'session/new');
    expect(created?.params?._meta).toEqual(meta);
  });

  it('is omitted when the host gives none', async () => {
    const { daemon } = fixture(2);
    await spawn(daemon, 1);
    const created = requests.find((request) => request.method === 'session/new');
    expect(created?.params).not.toHaveProperty('_meta');
  });
});
