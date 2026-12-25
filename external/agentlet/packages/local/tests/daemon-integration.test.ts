import { createServer, type Server } from 'node:http';
import { arch, hostname, platform, tmpdir } from 'node:os';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  AgentMethods,
  AgentletMethods,
  ServerMethods,
  type AgentHelloParams,
  type AgentletHelloParams,
  type JsonRpcMessage,
} from '@agentlet/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { Agentlet } from '../src/agentlet.js';
import { Logger } from '../src/logger.js';

function waitUntil(predicate: () => boolean, timeout = 5_000): Promise<void> {
  const deadline = Date.now() + timeout;
  return new Promise((resolve, reject) => {
    const poll = (): void => {
      if (predicate()) return resolve();
      if (Date.now() >= deadline)
        return reject(new Error('Timed out waiting for condition'));
      setTimeout(poll, 10);
    };
    poll();
  });
}

describe('agentlet daemon integration', () => {
  let httpServer: Server | undefined;
  let gateway: WebSocketServer | undefined;
  let controlSocket: WebSocket | undefined;
  let sessionSocket: WebSocket | undefined;
  let exitSpy: ReturnType<typeof vi.spyOn> | undefined;
  let fixtureDir: string | undefined;
  const ownedPids: number[] = [];
  const initialSigint = process.listeners('SIGINT');
  const initialSigterm = process.listeners('SIGTERM');

  afterEach(async () => {
    if (controlSocket?.readyState === WebSocket.OPEN) {
      controlSocket.send(
        JSON.stringify({
          jsonrpc: '2.0',
          method: ServerMethods.SHUTDOWN,
          params: { reason: 'test_complete' },
        }),
      );
      await waitUntil(() => (exitSpy?.mock.calls.length ?? 0) > 0).catch(
        () => undefined,
      );
    }
    sessionSocket?.close();
    controlSocket?.close();
    for (const pid of ownedPids.splice(0)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch (error) {
        if (
          !(error instanceof Error && 'code' in error && error.code === 'ESRCH')
        )
          throw error;
      }
    }
    gateway?.close();
    await new Promise<void>((resolve) => {
      if (!httpServer?.listening) return resolve();
      httpServer.close(() => resolve());
    });
    if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true });
    exitSpy?.mockRestore();
    for (const listener of process.listeners('SIGINT')) {
      if (!initialSigint.includes(listener))
        process.removeListener('SIGINT', listener);
    }
    for (const listener of process.listeners('SIGTERM')) {
      if (!initialSigterm.includes(listener))
        process.removeListener('SIGTERM', listener);
    }
  });

  it('advertises discovery, refuses retired Team calls, and preserves generic ACP launch', async () => {
    exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never);
    fixtureDir = join(process.cwd(), `.agentlet-daemon-test-${randomUUID()}`);
    mkdirSync(fixtureDir);
    const mockAgentPath = join(fixtureDir, 'mock-acp-agent.cjs');
    const envPath = join(fixtureDir, 'environment.json');
    writeFileSync(
      mockAgentPath,
      [
        `require('node:fs').writeFileSync(${JSON.stringify(envPath)}, JSON.stringify({ entry: process.env.TOOL_ENTRY, token: process.env.AGENTLET_TOKEN, server: process.env.AGENTLET_SERVER, rfs: process.env.HUABU_RFS_URL, thread: process.env.HUABU_THREAD_ID }))`,
        "const readline = require('node:readline')",
        'const rl = readline.createInterface({ input: process.stdin })',
        "rl.on('line', (line) => {",
        '  const message = JSON.parse(line)',
        "  if (message.method === 'initialize') {",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'mock-agent', version: '1.0.0' } } }) + '\\n')",
        "  } else if (message.method === 'session/new') {",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'native-bootstrap', update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'review', description: 'Review changes', input: null }] } } }) + '\\n')",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'native-bootstrap' } }) + '\\n')",
        '  }',
        '})',
      ].join('\n'),
    );

    const controlMessages: JsonRpcMessage[] = [];
    const sessionMessages: JsonRpcMessage[] = [];
    let controlHello: AgentletHelloParams | undefined;
    let sessionHello: AgentHelloParams | undefined;
    gateway = new WebSocketServer({ noServer: true });
    httpServer = createServer();
    httpServer.on('upgrade', (request, socket, head) => {
      const url = new URL(request.url ?? '/', 'http://localhost');
      const accept = (): void => {
        gateway?.handleUpgrade(request, socket, head, (webSocket) => {
          gateway?.emit('connection', webSocket, request);
        });
      };
      if (url.searchParams.get('role') === 'session') setTimeout(accept, 200);
      else accept();
    });
    gateway.on('connection', (socket, request) => {
      const url = new URL(request.url ?? '/', 'http://localhost');
      const role = url.searchParams.get('role');
      expect(url.searchParams.get('token')).toBe('test-token');
      socket.on('message', (data) => {
        const message = JSON.parse(data.toString()) as JsonRpcMessage;
        if (role === 'agentlet') {
          controlSocket = socket;
          controlMessages.push(message);
          if ('method' in message && message.method === AgentletMethods.HELLO) {
            if (controlHello) {
              socket.send(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: message.id,
                  result: { agentletId: 'machine-a', status: 'registered' },
                }),
              );
            }
            controlHello = message.params as unknown as AgentletHelloParams;
          }
          return;
        }
        sessionSocket = socket;
        sessionMessages.push(message);
        if ('method' in message && message.method === AgentMethods.HELLO) {
          sessionHello = message.params as unknown as AgentHelloParams;
          socket.send(
            JSON.stringify({
              jsonrpc: '2.0',
              id: message.id,
              result: { sessionId: 'native-bootstrap', status: 'connected' },
            }),
          );
        }
      });
    });
    await new Promise<void>((resolve) =>
      httpServer?.listen(0, '127.0.0.1', resolve),
    );
    const { port } = httpServer.address() as { port: number };
    const bootstrapEnv = {
      TOOL_ENTRY: ' relative entry=a=b ',
      RESOURCE_DIR: fixtureDir,
    };
    const daemon = new Agentlet(
      {
        server: `ws://127.0.0.1:${port}/api/bridge`,
        token: 'test-token',
        reconnectMax: 1,
        bufferLimit: 1000,
        heartbeat: 0,
        allowInsecure: true,
        logLevel: 'error',
        agentletId: 'machine-a',
        maxAgents: 1,
        bootstrapEnv,
      },
      new Logger('error'),
    );
    bootstrapEnv.TOOL_ENTRY = 'must-not-change';
    await daemon.start();
    await waitUntil(() => controlHello !== undefined);
    expect(controlHello).toMatchObject({
      agentletId: 'machine-a',
      agentletProfile: {
        machine: { hostname: hostname(), platform: platform(), arch: arch() },
        capabilities: {
          harnessDiscovery: { version: 2 },
          harnessLaunch: { version: 2 },
          sessionPreferences: true,
        },
      },
    });

    async function request(
      id: number,
      method: string,
      params: Record<string, unknown>,
    ) {
      controlSocket?.send(
        JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      );
      await waitUntil(() =>
        controlMessages.some((message) => 'id' in message && message.id === id),
      );
      return controlMessages.find(
        (message) => 'id' in message && message.id === id,
      );
    }
    expect(await request(6, ServerMethods.LIST, {})).toMatchObject({
      error: { message: 'Agentlet control handshake is not complete' },
    });
    controlSocket?.send(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: { agentletId: 'machine-a', status: 'registered' },
      }),
    );
    expect(await request(7, 'agent-team/scan', {})).toMatchObject({
      error: { code: -32601 },
    });
    expect(
      await request(8, ServerMethods.SPAWN, {
        sessionSpec: {
          command: 'must-not-run',
          agentTeam: { agentDir: fixtureDir },
        },
      }),
    ).toMatchObject({
      error: { code: -32602, message: expect.stringContaining('agentTeam') },
    });
    expect(
      await request(9, ServerMethods.DISCOVER_HARNESSES, {
        rootPath: fixtureDir,
      }),
    ).toMatchObject({ error: { code: -32602 } });
    expect(
      await request(29, ServerMethods.SPAWN, {
        appId: 'invalid-prefs',
        sessionSpec: {
          launch: { kind: 'acp-harness', harnessId: 'copilot' },
          sessionPreferences: { model: 'bad model with spaces' },
        },
      }),
    ).toMatchObject({
      error: {
        code: -32602,
        message: expect.stringContaining('Invalid sessionPreferences'),
      },
    });

    for (const [id, env] of [
      [20, { TOOL_ENTRY: ' relative entry=a=b ' }],
      [21, { AGENTLET_TOKEN: 'test-token' }],
      [22, { AGENTLET_SERVER: 'ws://obsolete.example' }],
    ] as const) {
      expect(
        await request(id, ServerMethods.SPAWN, {
          appId: 'invalid-env',
          sessionSpec: {
            command: `node ${JSON.stringify(mockAgentPath)}`,
            env,
          },
        }),
      ).toMatchObject({
        error: {
          code: -32602,
          message: expect.stringContaining('protected environment key'),
        },
      });
      expect(existsSync(envPath)).toBe(false);
    }
    controlSocket?.send(
      JSON.stringify({
        jsonrpc: '2.0',
        method: ServerMethods.SEND_RESOURCE,
        params: {
          destination: '${RESOURCE_DIR}/resource.txt',
          content: 'explicit resource',
        },
      }),
    );
    await waitUntil(() => existsSync(join(fixtureDir!, 'resource.txt')));
    expect(readFileSync(join(fixtureDir, 'resource.txt'), 'utf8')).toBe(
      'explicit resource',
    );

    expect(
      await request(10, ServerMethods.SPAWN, {
        appId: 'thread-a',
        workloadType: 'Job',
        sessionSpec: {
          command: `node ${JSON.stringify(mockAgentPath)}`,
          env: {
            HUABU_RFS_URL: 'http://host/rfs/space',
            HUABU_THREAD_ID: 'thread-a',
          },
        },
      }),
    ).toMatchObject({
      result: { sessionId: 'native-bootstrap', pid: expect.any(Number) },
    });
    expect(JSON.parse(readFileSync(envPath, 'utf8'))).toEqual({
      entry: ' relative entry=a=b ',
      token: 'test-token',
      server: `ws://127.0.0.1:${port}/api/bridge`,
      rfs: 'http://host/rfs/space',
      thread: 'thread-a',
    });
    expect(sessionSocket).toBeUndefined();
    await waitUntil(() => sessionHello !== undefined);
    expect(sessionHello).toMatchObject({
      sessionId: 'native-bootstrap',
      sessionProfile: {
        agentletId: 'machine-a',
        machine: { hostname: hostname(), platform: platform(), arch: arch() },
      },
    });
    await waitUntil(() =>
      sessionMessages.some(
        (message) => 'method' in message && message.method === 'session/update',
      ),
    );
    expect(
      await request(11, ServerMethods.SPAWN, {
        appId: 'thread-b',
        workloadType: 'Deployment',
        sessionSpec: { command: `node ${JSON.stringify(mockAgentPath)}` },
      }),
    ).toMatchObject({
      error: {
        data: {
          code: 'capacity_exhausted',
          limit: 1,
          active: {
            total: 1,
            jobs: 1,
            deployments: 0,
            unknown: 0,
            stopping: 0,
          },
        },
      },
    });
    expect(
      await request(12, ServerMethods.STOP, { sessionId: 'native-bootstrap' }),
    ).toMatchObject({ result: { stopped: true, disposition: 'stopped' } });
    expect(
      await request(13, ServerMethods.STOP, { sessionId: 'native-bootstrap' }),
    ).toMatchObject({
      result: { stopped: true, disposition: 'already_absent' },
    });
    expect(
      await request(14, ServerMethods.SPAWN, {
        appId: 'thread-c',
        workloadType: 'Deployment',
        sessionSpec: { command: `node ${JSON.stringify(mockAgentPath)}` },
      }),
    ).toMatchObject({
      result: { sessionId: 'native-bootstrap', pid: expect.any(Number) },
    });
    expect(
      await request(15, ServerMethods.STOP, { sessionId: 'native-bootstrap' }),
    ).toMatchObject({ result: { stopped: true } });
    const restartAgentPath = join(fixtureDir, 'restart-agent.cjs');
    const restartPidsPath = join(fixtureDir, 'restart-pids.json');
    if (process.platform !== 'win32') {
      writeFileSync(
        restartAgentPath,
        [
          readFileSync(mockAgentPath, 'utf8'),
          "process.on('SIGTERM', () => {})",
          'setInterval(() => {}, 1000)',
          "const { spawn } = require('node:child_process')",
          `const child = spawn(process.execPath, ['-e', ${JSON.stringify("process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); process.send('ready')")}], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })`,
          "child.on('message', () => require('node:fs').writeFileSync(process.argv[2], JSON.stringify({ pid: process.pid, childPid: child.pid })))",
        ].join('\n'),
      );
    }
    expect(
      await request(16, ServerMethods.SPAWN, {
        appId: 'thread-before-restart',
        sessionSpec: {
          command: `node ${JSON.stringify(process.platform === 'win32' ? mockAgentPath : restartAgentPath)} ${JSON.stringify(restartPidsPath)}`,
          autoRestart: true,
        },
      }),
    ).toMatchObject({ result: { sessionId: 'native-bootstrap' } });
    if (process.platform !== 'win32') {
      await waitUntil(() => existsSync(restartPidsPath));
      const pids: { pid: number; childPid: number } = JSON.parse(
        readFileSync(restartPidsPath, 'utf8'),
      );
      ownedPids.push(pids.pid, pids.childPid);
    }
    await waitUntil(() => sessionSocket?.readyState === WebSocket.OPEN);
    const oldControlSocket = controlSocket;
    const oldSessionSocket = sessionSocket;
    const helloCount = () =>
      controlMessages.filter(
        (message) =>
          'method' in message && message.method === AgentletMethods.HELLO,
      ).length;
    const beforeRestart = helloCount();
    controlSocket?.send(
      JSON.stringify({
        jsonrpc: '2.0',
        method: ServerMethods.SHUTDOWN,
        params: { reason: 'server_shutting_down' },
      }),
    );
    await waitUntil(() => oldControlSocket?.readyState === WebSocket.CLOSED);
    await waitUntil(
      () => oldSessionSocket?.readyState === WebSocket.CLOSED,
      10_000,
    );
    await new Promise<void>((resolve, reject) =>
      httpServer?.close((error) => (error ? reject(error) : resolve())),
    );
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect(exitSpy).not.toHaveBeenCalled();
    await new Promise<void>((resolve) =>
      httpServer?.listen(port, '127.0.0.1', resolve),
    );
    await waitUntil(() => helloCount() > beforeRestart);
    for (const pid of ownedPids) expect(() => process.kill(pid, 0)).toThrow();
    ownedPids.length = 0;
    expect(controlHello?.agentletId).toBe('machine-a');
    expect(await request(17, ServerMethods.LIST, {})).toMatchObject({
      result: { agents: [] },
    });
    const beforeSessionLoss = sessionSocket;
    expect(
      await request(18, ServerMethods.SPAWN, {
        appId: 'thread-after-restart',
        sessionSpec: { command: `node ${JSON.stringify(mockAgentPath)}` },
      }),
    ).toMatchObject({ result: { sessionId: 'native-bootstrap' } });
    await waitUntil(
      () =>
        sessionSocket !== beforeSessionLoss &&
        sessionSocket?.readyState === WebSocket.OPEN,
    );
    sessionSocket?.terminate();
    let afterSessionLoss: JsonRpcMessage | undefined;
    for (let attempt = 0; attempt < 50; attempt++) {
      afterSessionLoss = await request(200 + attempt, ServerMethods.LIST, {});
      if (
        afterSessionLoss &&
        'result' in afterSessionLoss &&
        typeof afterSessionLoss.result === 'object' &&
        afterSessionLoss.result !== null &&
        'agents' in afterSessionLoss.result &&
        Array.isArray(afterSessionLoss.result.agents) &&
        afterSessionLoss.result.agents.length === 0
      )
        break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(afterSessionLoss).toMatchObject({ result: { agents: [] } });
    expect(
      await request(19, ServerMethods.STOP, { sessionId: 'native-bootstrap' }),
    ).toMatchObject({
      result: { stopped: true, disposition: 'already_absent' },
    });
    const pendingAgentPath = join(fixtureDir, 'pending-agent.cjs');
    const pendingStarted = join(fixtureDir, 'pending-started');
    writeFileSync(
      pendingAgentPath,
      [
        `require('node:fs').writeFileSync(${JSON.stringify(pendingStarted)}, 'started')`,
        'process.stdin.resume()',
      ].join('\n'),
    );
    controlSocket?.send(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 100,
        method: ServerMethods.SPAWN,
        params: {
          sessionSpec: { command: `node ${JSON.stringify(pendingAgentPath)}` },
        },
      }),
    );
    await waitUntil(() => existsSync(pendingStarted));
    const beforePendingRestart = helloCount();
    controlSocket?.send(
      JSON.stringify({
        jsonrpc: '2.0',
        method: ServerMethods.SHUTDOWN,
        params: { reason: 'server_shutting_down' },
      }),
    );
    await waitUntil(() => helloCount() > beforePendingRestart);
    expect(await request(101, ServerMethods.LIST, {})).toMatchObject({
      result: { agents: [] },
    });
    expect(
      await request(102, ServerMethods.SPAWN, {
        appId: 'thread-after-pending-restart',
        sessionSpec: { command: `node ${JSON.stringify(mockAgentPath)}` },
      }),
    ).toMatchObject({ result: { sessionId: 'native-bootstrap' } });
    expect(
      await request(103, ServerMethods.STOP, { sessionId: 'native-bootstrap' }),
    ).toMatchObject({ result: { stopped: true } });
    controlSocket?.send(
      JSON.stringify({ jsonrpc: '2.0', method: ServerMethods.SHUTDOWN }),
    );
    await waitUntil(() => (exitSpy?.mock.calls.length ?? 0) > 0);
    expect(exitSpy).toHaveBeenCalledWith(0);
  }, 30_000);

  it.each([
    ['resume', false, 0],
    ['resume', true, 0],
    ['load', false, 0],
    ['load', true, 0],
    ['resume', false, 2200],
    ['resume', true, 2200],
    ['load', false, 2200],
    ['load', true, 2200],
    ['unavailable', false, 0],
  ] as const)(
    'recovers through bootstrap after a dedicated ACP process exits (%s, active=%s, delay=%s)',
    async (mode, active, waitMs) => {
      controlSocket = undefined;
      sessionSocket = undefined;
      exitSpy = vi
        .spyOn(process, 'exit')
        .mockImplementation((() => undefined) as never);
      fixtureDir = mkdtempSync(join(tmpdir(), 'agentlet-recovery-'));
      const agentPath = join(fixtureDir, 'agent.cjs');
      const tracePath = join(fixtureDir, 'trace.jsonl');
      writeFileSync(
        agentPath,
        `
const fs = require('node:fs');
let initialized = false, ready = false;
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(tracePath)}, JSON.stringify({ pid: process.pid, method: message.method, text: message.params?.prompt?.[0]?.text }) + '\\n');
  const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, ...value }) + '\\n');
  if (message.method === 'initialize') {
    initialized = true;
    send({ result: { protocolVersion: 1, agentCapabilities: ${JSON.stringify(mode === 'load' ? { loadSession: true } : { sessionCapabilities: { resume: {} } })} } });
  } else if (message.method === 'session/new') {
    ready = true;
    send({ result: { sessionId: 'recovery-native' } });
  } else if (message.method === 'session/resume' || message.method === 'session/load') {
    if (${JSON.stringify(mode)} === 'unavailable') send({ error: { code: -32002, message: 'Native session unavailable' } });
    else { ready = true; send({ result: {} }); }
  } else if (message.method === 'test/crash') process.exit(17);
  else if (message.method === 'session/prompt') {
    if (!initialized || !ready) send({ error: { code: -32600, message: 'ACP connection must be initialized before session/prompt' } });
    else if (message.params.prompt[0].text === 'uncertain-action') process.exit(17);
    else send({ result: { stopReason: 'end_turn' } });
  }
});
`,
      );
      const controlMessages: JsonRpcMessage[] = [];
      const sessionMessages: JsonRpcMessage[] = [];
      const sockets: WebSocket[] = [];
      httpServer = createServer();
      gateway = new WebSocketServer({ server: httpServer });
      gateway.on('connection', (socket, request) => {
        const role = new URL(
          request.url ?? '/',
          'http://localhost',
        ).searchParams.get('role');
        socket.on('message', (data) => {
          const message = JSON.parse(data.toString()) as JsonRpcMessage;
          if (role === 'agentlet') {
            controlSocket = socket;
            controlMessages.push(message);
            if ('method' in message && message.method === AgentletMethods.HELLO)
              socket.send(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: message.id,
                  result: { agentletId: 'machine-a', status: 'registered' },
                }),
              );
          } else {
            sessionMessages.push(message);
            if ('method' in message && message.method === AgentMethods.HELLO) {
              sessionSocket = socket;
              sockets.push(socket);
              socket.send(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: message.id,
                  result: { sessionId: 'recovery-native', status: 'connected' },
                }),
              );
            }
          }
        });
      });
      await new Promise<void>((resolve) =>
        httpServer?.listen(0, '127.0.0.1', resolve),
      );
      const address = httpServer.address();
      if (!address || typeof address === 'string')
        throw new Error('Missing test address');
      const daemon = new Agentlet(
        {
          server: `ws://127.0.0.1:${address.port}/bridge`,
          token: 'test-token',
          agentletId: 'machine-a',
          allowInsecure: true,
          maxAgents: 1,
          heartbeat: 0,
          reconnectMax: 1,
          bufferLimit: 10,
          logLevel: 'error',
        },
        new Logger('error'),
      );
      await daemon.start();
      await waitUntil(() => controlSocket !== undefined);
      async function spawn(id: number, resume = false) {
        controlSocket?.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            method: ServerMethods.SPAWN,
            params: {
              appId: 'recovery-thread',
              ...(resume ? { sessionId: 'recovery-native' } : {}),
              sessionSpec: {
                command: `node ${JSON.stringify(agentPath)}`,
                cwd: fixtureDir,
                autoRestart: true,
              },
            },
          }),
        );
        await waitUntil(() =>
          controlMessages.some((m) => 'id' in m && m.id === id),
        );
        return controlMessages.find((m) => 'id' in m && m.id === id);
      }
      expect(await spawn(100)).toHaveProperty(
        'result.sessionId',
        'recovery-native',
      );
      await waitUntil(() => sockets.length === 1);
      const first = sockets[0];
      first.send(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 200,
          method: 'session/prompt',
          params: {
            sessionId: 'recovery-native',
            prompt: [{ type: 'text', text: 'first' }],
          },
        }),
      );
      await waitUntil(() =>
        sessionMessages.some((m) => 'id' in m && m.id === 200),
      );
      expect(
        sessionMessages.find((m) => 'id' in m && m.id === 200),
      ).toHaveProperty('result.stopReason', 'end_turn');
      first.send(
        JSON.stringify(
          active
            ? {
                jsonrpc: '2.0',
                id: 201,
                method: 'session/prompt',
                params: {
                  sessionId: 'recovery-native',
                  prompt: [{ type: 'text', text: 'uncertain-action' }],
                },
              }
            : { jsonrpc: '2.0', method: 'test/crash' },
        ),
      );
      await waitUntil(() =>
        sessionMessages.some(
          (m) => 'method' in m && m.method === AgentMethods.EXITED,
        ),
      );
      expect(
        sessionMessages.find(
          (m) => 'method' in m && m.method === AgentMethods.EXITED,
        ),
      ).toHaveProperty('params.willRestart', false);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      const recovered = await spawn(101, true);
      if (mode === 'unavailable') {
        expect(recovered).toHaveProperty(
          'error.data.code',
          'session_resume_unavailable',
        );
        expect(sockets).toHaveLength(1);
      } else {
        expect(recovered).toHaveProperty('result.sessionId', 'recovery-native');
        await waitUntil(() => sockets.length === 2);
        sockets[1].send(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 202,
            method: 'session/prompt',
            params: {
              sessionId: 'recovery-native',
              prompt: [{ type: 'text', text: 'next' }],
            },
          }),
        );
        await waitUntil(() =>
          sessionMessages.some((m) => 'id' in m && m.id === 202),
        );
        expect(
          sessionMessages.find((m) => 'id' in m && m.id === 202),
        ).toHaveProperty('result.stopReason', 'end_turn');
      }
      const records = readFileSync(tracePath, 'utf8')
        .trim()
        .split('\n')
        .map(
          (line) =>
            JSON.parse(line) as { pid: number; method: string; text?: string },
        );
      const pids = [...new Set(records.map((record) => record.pid))];
      expect(pids).toHaveLength(2);
      expect(
        records
          .filter((record) => record.pid === pids[1])
          .map((record) => record.method),
      ).toEqual([
        'initialize',
        mode === 'load' ? 'session/load' : 'session/resume',
        ...(mode === 'unavailable' ? [] : ['session/prompt']),
      ]);
      expect(
        records.filter((record) => record.text === 'uncertain-action'),
      ).toHaveLength(active ? 1 : 0);
      await daemon.stop();
    },
    15_000,
  );

  it('exits nonzero when the control handshake is rejected', async () => {
    exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never);
    httpServer = createServer();
    gateway = new WebSocketServer({ server: httpServer });
    gateway.on('connection', (socket) => {
      controlSocket = socket;
      socket.on('message', (data) => {
        const message = JSON.parse(data.toString()) as JsonRpcMessage;
        if ('method' in message && message.method === AgentletMethods.HELLO) {
          socket.send(
            JSON.stringify({
              jsonrpc: '2.0',
              id: message.id,
              error: { code: -32000, message: 'Authentication rejected' },
            }),
          );
        }
      });
    });
    await new Promise<void>((resolve) =>
      httpServer?.listen(0, '127.0.0.1', resolve),
    );
    const address = httpServer.address();
    if (!address || typeof address === 'string')
      throw new Error('Missing test server address');
    const daemon = new Agentlet(
      {
        server: `ws://127.0.0.1:${address.port}/bridge`,
        token: 'test-token',
        reconnectMax: 1,
        bufferLimit: 1000,
        heartbeat: 0,
        allowInsecure: true,
        logLevel: 'error',
        agentletId: 'machine-a',
        maxAgents: 1,
      },
      new Logger('error'),
    );
    await daemon.start();
    await waitUntil(() => (exitSpy?.mock.calls.length ?? 0) > 0);
    expect(exitSpy).toHaveBeenCalledWith(1);
  });
});
