import { describe, expect, it, vi } from 'vitest';

import { AcpAgentClient, AcpPromptNotSentError } from './client.js';

import type {
  AgentletConnection,
  AcpMessage,
  LifecycleEvent,
} from '@agenetes/agentlet-host';

function createConnection(): {
  connection: AgentletConnection;
  emitLifecycle(event: LifecycleEvent): void;
} {
  const lifecycleHandlers: Array<(event: LifecycleEvent) => void> = [];
  const connection: AgentletConnection = {
    sessionId: 'session-1',
    agentletId: 'agentlet-1',
    role: 'agent-session',
    metadata: {},
    status: 'connected',
    connectedAt: new Date(0),
    sessionProfile: undefined,
    agentletProfile: undefined,
    send: vi.fn((_message: AcpMessage) => undefined),
    onMessage: vi.fn(),
    onLifecycle: (handler) => lifecycleHandlers.push(handler),
    disconnect: vi.fn(),
  };
  return {
    connection,
    emitLifecycle: (event) => {
      for (const handler of lifecycleHandlers) handler(event);
    },
  };
}

describe('AcpAgentClient lifecycle cleanup', () => {
  it.each(['idle', 'active'] as const)(
    'cancels a permission request without an approval handler when %s',
    async (state) => {
      const { connection, emitLifecycle } = createConnection();
      const logger = {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      };
      const client = new AcpAgentClient(connection, {
        scopeName: 'test',
        logger,
      });
      const prompt =
        state === 'active'
          ? client.prompt(
              'session-1',
              [{ type: 'text', text: 'work' }],
              vi.fn(),
            )
          : undefined;
      const rejected = prompt
        ? expect(prompt).rejects.toBeDefined()
        : undefined;
      if (prompt)
        await vi.waitFor(() => expect(connection.send).toHaveBeenCalled());
      const receive = vi.mocked(connection.onMessage).mock.calls[0][0];
      receive({
        jsonrpc: '2.0',
        id: 'approval-1',
        method: 'session/request_permission',
        params: {
          sessionId: 'session-1',
          toolCall: {
            toolCallId: 'tool-1',
            title: 'Write file',
            kind: 'edit',
            status: 'pending',
          },
          options: [
            { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          ],
        },
      });
      await vi.waitFor(() =>
        expect(connection.send).toHaveBeenCalledWith({
          jsonrpc: '2.0',
          id: 'approval-1',
          result: { outcome: { outcome: 'cancelled' } },
        }),
      );
      expect(client.hasPendingPermissions('session-1')).toBe(false);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 'session-1' }),
        '[acp] session/request_permission cancelled: no approval handler',
      );
      emitLifecycle({ type: 'agent/disconnected', reason: 'websocket_closed' });
      await rejected;
    },
  );

  it.each(['answer', 'disconnect'] as const)(
    'reports pending approval only for its session and clears it on %s',
    async (finish) => {
      const { connection, emitLifecycle } = createConnection();
      const client = new AcpAgentClient(connection, { scopeName: 'test' });
      const notify = vi.fn();
      const prompt = client.prompt(
        'session-1',
        [{ type: 'text', text: 'work' }],
        vi.fn(),
        undefined,
        notify,
      );
      const rejected = expect(prompt).rejects.toBeDefined();
      await vi.waitFor(() => expect(connection.send).toHaveBeenCalled());
      expect(client.hasPendingPermissions('session-1')).toBe(false);
      const receive = vi.mocked(connection.onMessage).mock.calls[0][0];
      receive({
        jsonrpc: '2.0',
        id: 'approval-1',
        method: 'session/request_permission',
        params: {
          sessionId: 'session-1',
          toolCall: {
            toolCallId: 'tool-1',
            title: 'Write file',
            kind: 'edit',
            status: 'pending',
          },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        },
      });
      await vi.waitFor(() => expect(notify).toHaveBeenCalled());
      expect(client.hasPendingPermissions('session-1')).toBe(true);
      expect(client.hasPendingPermissions('other-session')).toBe(false);
      if (finish === 'answer') {
        expect(
          client.resolvePermission(notify.mock.calls[0][0].requestId, {
            optionId: 'allow',
          }),
        ).toBe(true);
        expect(client.hasPendingPermissions('session-1')).toBe(false);
      }
      emitLifecycle({ type: 'agent/disconnected', reason: 'websocket_closed' });
      await rejected;
      expect(client.hasPendingPermissions('session-1')).toBe(false);
    },
  );
  it.each([undefined, {}, { image: false }, { image: 'true' }])(
    'rejects images before sending when image capability is not explicitly true: %j',
    async (promptCapabilities) => {
      const { connection, emitLifecycle } = createConnection();
      const client = new AcpAgentClient(connection, { scopeName: 'test' });
      client.seedFromRecord({
        protocolVersion: 1,
        agentCapabilities: { promptCapabilities },
      });
      await expect(
        client.prompt(
          'session-1',
          [{ type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }],
          vi.fn(),
        ),
      ).rejects.toThrow('does not advertise ACP image input support');
      expect(connection.send).not.toHaveBeenCalled();
      emitLifecycle({ type: 'agent/disconnected', reason: 'websocket_closed' });
    },
  );

  it('passes image content blocks intact when image capability is advertised', async () => {
    const { connection, emitLifecycle } = createConnection();
    const client = new AcpAgentClient(connection, { scopeName: 'test' });
    client.seedFromRecord({
      protocolVersion: 1,
      agentCapabilities: { promptCapabilities: { image: true } },
    });
    const blocks = [
      { type: 'image' as const, data: 'aGVsbG8=', mimeType: 'image/png' },
    ];
    const prompt = client.prompt('session-1', blocks, vi.fn());
    const rejected = expect(prompt).rejects.toBeDefined();
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalled());
    expect(connection.send).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'session/prompt',
        params: { sessionId: 'session-1', prompt: blocks },
      }),
    );
    emitLifecycle({ type: 'agent/disconnected', reason: 'websocket_closed' });
    await rejected;
  });
  it('steers through the extension method with the idle fallback opted in', async () => {
    const { connection, emitLifecycle } = createConnection();
    const client = new AcpAgentClient(connection, { scopeName: 'test' });
    client.seedFromRecord({
      protocolVersion: 1,
      _meta: { steering: { supported: true } },
    });
    const blocks = [{ type: 'text' as const, text: 'change course' }];
    const steered = client.steer('session-1', blocks);
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalled());
    const sent = vi.mocked(connection.send).mock.calls[0]?.[0] as unknown as {
      id: number;
      method: string;
      params: unknown;
    };
    expect(sent.method).toBe('_session/steering');
    expect(sent.params).toEqual({
      sessionId: 'session-1',
      prompt: blocks,
      _meta: { steering: { idleBehavior: 'promptRequired' } },
    });
    const deliver = vi.mocked(connection.onMessage).mock.calls[0]?.[0];
    deliver?.({
      jsonrpc: '2.0',
      id: sent.id,
      result: { outcome: 'injected' },
    } as AcpMessage);
    await expect(steered).resolves.toBe('injected');
    emitLifecycle({ type: 'agent/disconnected', reason: 'websocket_closed' });
  });

  it('does not steer an agent that does not announce steering', async () => {
    const { connection, emitLifecycle } = createConnection();
    const client = new AcpAgentClient(connection, { scopeName: 'test' });
    client.seedFromRecord({ protocolVersion: 1 });
    await expect(
      client.steer('session-1', [{ type: 'text', text: 'hi' }]),
    ).resolves.toBe('unsupported');
    expect(connection.send).not.toHaveBeenCalled();
    emitLifecycle({ type: 'agent/disconnected', reason: 'websocket_closed' });
  });

  it('rejects an in-flight prompt and closes the client when the session is suspended', async () => {
    const { connection, emitLifecycle } = createConnection();
    const client = new AcpAgentClient(connection, { scopeName: 'test' });
    const prompt = client.prompt(
      'session-1',
      [{ type: 'text', text: 'work' }],
      vi.fn(),
    );

    emitLifecycle({
      type: 'agent/suspended',
      sessionId: 'session-1',
      reason: 'idle_timeout',
    });

    await expect(prompt).rejects.toBeDefined();
    expect(client.isClosed).toBe(true);
    await expect(
      client.prompt('session-1', [{ type: 'text', text: 'retry' }], vi.fn()),
    ).rejects.toThrow('AcpAgentClient is closed');
  });

  it('reports a prompt that failed before it was sent as not sent', async () => {
    const closed = createConnection();
    const closedClient = new AcpAgentClient(closed.connection, {
      scopeName: 'test',
    });
    closed.emitLifecycle({ type: 'agent/exited', code: 1, signal: null });
    await expect(
      closedClient.prompt('session-1', [{ type: 'text', text: 'hi' }], vi.fn()),
    ).rejects.toBeInstanceOf(AcpPromptNotSentError);
    expect(closed.connection.send).not.toHaveBeenCalled();

    // The connection refuses the request, as a full outbound buffer does.
    const refusing = createConnection();
    vi.mocked(refusing.connection.send).mockImplementation(() => {
      throw new Error('Outbound buffer full');
    });
    const refusedClient = new AcpAgentClient(refusing.connection, {
      scopeName: 'test',
    });
    const refused = refusedClient
      .prompt('session-1', [{ type: 'text', text: 'hi' }], vi.fn())
      .catch((error: unknown) => error);
    expect(await refused).toBeInstanceOf(AcpPromptNotSentError);
    expect(await refused).toMatchObject({ message: 'Outbound buffer full' });
    refusing.emitLifecycle({ type: 'agent/disconnected', reason: 'closed' });
  });

  it('keeps a prompt that failed after it was sent an ordinary error', async () => {
    const { connection, emitLifecycle } = createConnection();
    const client = new AcpAgentClient(connection, { scopeName: 'test' });
    const failure = client
      .prompt('session-1', [{ type: 'text', text: 'work' }], vi.fn())
      .catch((error: unknown) => error);
    await vi.waitFor(() =>
      expect(connection.send).toHaveBeenCalledWith(
        expect.objectContaining({ method: 'session/prompt' }),
      ),
    );

    emitLifecycle({ type: 'agent/disconnected', reason: 'websocket_closed' });

    const error = await failure;
    expect(error).not.toBeInstanceOf(AcpPromptNotSentError);
    expect(error).toMatchObject({ message: 'ACP connection closed' });
  });

  it('closes the client when the session transport disconnects', () => {
    const { connection, emitLifecycle } = createConnection();
    const client = new AcpAgentClient(connection, { scopeName: 'test' });

    emitLifecycle({
      type: 'agent/disconnected',
      reason: 'websocket_closed',
    });

    expect(client.isClosed).toBe(true);
  });
});
