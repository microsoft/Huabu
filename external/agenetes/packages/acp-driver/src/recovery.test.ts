import { RequestError } from '@agentclientprotocol/sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AcpServiceError } from './errors.js';
import { AcpAgentHandle, lowerAcpInputs } from './handle.js';
import { emptyAcpOverlay } from './overlay.js';
import { acpSessionRegistry } from './session-registry.js';

import type {
  AcpCreateSpec,
  AcpDurableState,
  AcpSpec,
  AcpRuntimeLaunchContext,
} from './handle.js';
import type { AcpSessionEntry } from './session-registry.js';
import type {
  AgentTurn,
  SessionId,
  AgentStreamEvent,
} from '@agenetes/protocol';
import type { AgentCreateContext } from '@agenetes/runtime';

const sessionMocks = vi.hoisted(() => ({
  ensureAcpSession: vi.fn(),
  registerAcpStateListener: vi.fn(() => () => {}),
  reportEntryState: vi.fn(),
  awaitSelectionReplay: vi.fn(async () => {}),
  recordSessionSelection: vi.fn(),
  recordPromptUsage: vi.fn(),
  MODE_SELECTION_ID: 'mode',
  MODEL_SELECTION_ID: 'model',
}));

vi.mock('./session.js', () => sessionMocks);

const spec: AcpCreateSpec = {
  kind: 'acp',
  workloadType: 'Deployment',
  threadId: 'thread_1',
  namespace: { name: 'canvas_1' },
  spec: {
    agentletId: 'machine-a',
    binding: { alias: 'copilot', profileId: 'profile_1' },
    profileExecutionRevision: 7,
    recipe: {
      alias: 'copilot',
      command: 'copilot --acp',
      cwd: '/repo',
      autoRestart: true,
    },
  },
};

const foldedTurn = {
  request: { type: 'user_text' as const, content: 'earlier question' },
  transcript: [{ type: 'text' as const, data: { content: 'earlier answer' } }],
};

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
};

function durableContext(
  authorizeHistoryLoad: AgentCreateContext<AcpDurableState>['recovery']['authorizeHistoryLoad'],
  turns: readonly AgentTurn[] = [foldedTurn],
): AgentCreateContext<AcpDurableState> {
  return {
    recoveryInput: {
      state: {
        driverState: {
          sessionId: 'stale_session' as SessionId,
          initialPreambleDelivered: false,
        },
        metadata: { currentModeId: 'ask' },
      },
      turns,
    },
    recovery: { authorizeHistoryLoad },
  };
}

function sessionEntry(isClosed = false) {
  const prompt = vi.fn(
    async (
      ..._args: unknown[]
    ): Promise<{ stopReason: string; usage?: unknown }> => ({
      stopReason: 'end_turn',
    }),
  );
  return {
    entry: {
      client: { prompt, isClosed, shutdown: vi.fn() },
      sessionId: 'fresh_session',
      profileId: 'profile_1',
      namespace: spec.namespace,
      initialPreambleDelivered: false,
      persistedToDisk: false,
    } as unknown as AcpSessionEntry,
    prompt,
  };
}

const submission = {
  type: 'user_text',
  content: 'current request',
  rendered: [{ type: 'text' as const, text: 'current request' }],
};

describe('ACP durable history recovery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    acpSessionRegistry.remove('machine-a', spec.threadId, spec.namespace);
  });

  it.each(['Deployment', 'Job'] as const)(
    'resolves %s runtime context without replaying saved environment',
    async (workloadType) => {
      const saved: AcpCreateSpec = {
        ...spec,
        workloadType,
        threadId: workloadType === 'Job' ? '' : 'imported-thread',
        namespace: { name: 'imported-space', ownerId: 'target-workspace' },
        spec: {
          ...spec.spec,
          env: { ENDPOINT: 'old', OBSOLETE: 'old', CUSTOM: 'user' },
        },
      };
      const { entry } = sessionEntry();
      sessionMocks.ensureAcpSession.mockResolvedValue(entry);
      const resolveRuntimeEnvironment = vi.fn(
        async (_spec: AcpSpec, context: AcpRuntimeLaunchContext) => {
          expect(context.namespace).toEqual(saved.namespace);
          expect(context.agentletId).toBe('machine-a');
          expect(context.threadId).toEqual(
            workloadType === 'Job'
              ? expect.stringMatching(/^acp-job-/)
              : 'imported-thread',
          );
          return { ENDPOINT: 'current', OBSOLETE: undefined };
        },
      );
      const handle = new AcpAgentHandle(
        saved,
        durableContext(async () => ({ allowed: true, estimatedSize: 0 }), []),
        { getIdleTimeoutSecs: () => 600, resolveRuntimeEnvironment },
      );
      for await (const event of handle.run(submission, {
        overlay: emptyAcpOverlay(),
        logger,
      })) {
        expect(event.type).not.toBe('error');
      }
      expect(sessionMocks.ensureAcpSession).toHaveBeenCalledWith(
        expect.objectContaining({
          namespace: saved.namespace,
          recipe: saved.spec.recipe,
          env: { ENDPOINT: 'current', CUSTOM: 'user' },
          priorState: expect.objectContaining({
            driverState: expect.objectContaining({
              sessionId: 'stale_session',
            }),
          }),
        }),
      );
      expect(resolveRuntimeEnvironment).toHaveBeenCalledOnce();
      expect(saved.spec.env).toEqual({
        ENDPOINT: 'old',
        OBSOLETE: 'old',
        CUSTOM: 'user',
      });
    },
  );

  it('folds host side-channel events into the driver stream before termination', async () => {
    const { entry } = sessionEntry();
    sessionMocks.ensureAcpSession.mockResolvedValue(entry);
    const handle = new AcpAgentHandle(spec, {
      recovery: {
        authorizeHistoryLoad: async () => ({ allowed: true, estimatedSize: 0 }),
      },
    });

    const hostEvent = {
      type: 'tool_call' as const,
      data: {
        toolCallId: 'host-report',
        title: 'host report',
        status: 'completed' as const,
      },
    };
    const drainHostEvents = vi
      .fn()
      .mockReturnValueOnce([hostEvent])
      .mockReturnValue([]);
    const events: AgentStreamEvent[] = [];
    for await (const event of handle.run(submission, {
      overlay: emptyAcpOverlay(),
      logger,
      drainHostEvents,
    }))
      events.push(event);
    expect(events).toContainEqual(hostEvent);
    expect(events.at(-1)?.type).toBe('done');
    expect(events.indexOf(hostEvent)).toBeLessThan(events.length - 1);
  });

  it('throws before any event when the prompt fails with nothing from the agent', async () => {
    const { entry, prompt } = sessionEntry();
    sessionMocks.ensureAcpSession.mockResolvedValue(entry);
    const handle = new AcpAgentHandle(spec, {
      recovery: {
        authorizeHistoryLoad: async () => ({ allowed: true, estimatedSize: 0 }),
      },
    });
    const run = async () => {
      const events: AgentStreamEvent[] = [];
      for await (const event of handle.run(submission, {
        overlay: emptyAcpOverlay(),
        logger,
      }))
        events.push(event);
      return events;
    };

    // Never sent.
    prompt.mockRejectedValueOnce(new Error('AcpAgentClient is closed'));
    await expect(run()).rejects.toThrow('AcpAgentClient is closed');

    // Sent, then the connection closed before any reply or update.
    prompt.mockRejectedValueOnce(new Error('ACP connection closed'));
    await expect(run()).rejects.toThrow('ACP connection closed');

    // The agent answered with an error: it had the message.
    prompt.mockRejectedValueOnce(new RequestError(-32603, 'Internal error'));
    expect(await run()).toEqual([
      { type: 'error', data: { error: 'Internal error' } },
    ]);

    // The connection closed after the agent had started to answer.
    prompt.mockImplementationOnce(async (...args: unknown[]) => {
      const onUpdate = args[2] as (update: unknown) => void;
      onUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'partial' },
      });
      throw new Error('ACP connection closed');
    });
    expect((await run()).map((event) => event.type)).toEqual([
      'text_delta',
      'error',
    ]);

    // The agent sent only an update the translator drops, then the
    // connection closed: it was still at work on the message.
    prompt.mockImplementationOnce(async (...args: unknown[]) => {
      const onUpdate = args[2] as (update: unknown) => void;
      onUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
      });
      throw new Error('ACP connection closed');
    });
    expect(await run()).toEqual([
      { type: 'error', data: { error: 'ACP connection closed' } },
    ]);
  });

  it.each([
    {
      data: { details: 'Model quota exceeded', token: 'private-token' },
      expected: 'Internal error (-32603): Model quota exceeded',
    },
    {
      data: { details: 'Internal error', message: 'Model unavailable' },
      expected: 'Internal error (-32603): Model unavailable',
    },
    {
      data: { reason: 'Rate limit exceeded: /private/path?key=private-token' },
      expected: 'Internal error (-32603): Rate limit exceeded',
    },
    {
      data: {
        details: 'Authorization: Bearer private-token',
        message: { nested: 'private request' },
        reason: 'at prompt (/private/path:123)',
      },
      expected: 'Internal error',
    },
    { data: { details: 'Internal error' }, expected: 'Internal error' },
    { data: { details: 'x'.repeat(4096) }, expected: 'Internal error' },
  ])(
    'reports only safe prompt details in the event and warning ($#)',
    async ({ data, expected }) => {
      const { entry, prompt } = sessionEntry();
      sessionMocks.ensureAcpSession.mockResolvedValue(entry);
      prompt.mockRejectedValueOnce(RequestError.internalError(data));
      const handle = new AcpAgentHandle(spec, {
        recovery: {
          authorizeHistoryLoad: async () => ({
            allowed: true,
            estimatedSize: 0,
          }),
        },
      });
      const events = await Array.fromAsync(
        handle.run(submission, { overlay: emptyAcpOverlay(), logger }),
      );
      expect(events).toEqual([{ type: 'error', data: { error: expected } }]);
      expect(logger.warn).toHaveBeenCalledWith(
        { sessionId: entry.sessionId, err: expected },
        '[acp] session/prompt failed',
      );
    },
  );

  it('lets host events still in flight land before the terminal event', async () => {
    const { entry } = sessionEntry();
    sessionMocks.ensureAcpSession.mockResolvedValue(entry);
    const handle = new AcpAgentHandle(spec, {
      recovery: {
        authorizeHistoryLoad: async () => ({ allowed: true, estimatedSize: 0 }),
      },
    });
    const steered = {
      type: 'user_steer' as const,
      data: { content: 'Change course' },
    };
    let settled = false;
    let delivered = false;
    // The steer is only recorded once the host has settled.
    const drainHostEvents = vi.fn(() => {
      if (!settled || delivered) return [];
      delivered = true;
      return [steered];
    });
    const settleHostEvents = vi.fn(async () => {
      await Promise.resolve();
      settled = true;
    });
    const events: AgentStreamEvent[] = [];
    for await (const event of handle.run(submission, {
      overlay: emptyAcpOverlay(),
      logger,
      drainHostEvents,
      settleHostEvents,
    }))
      events.push(event);
    expect(settleHostEvents).toHaveBeenCalledOnce();
    expect(events).toContainEqual(steered);
    expect(events.indexOf(steered)).toBeLessThan(events.length - 1);
    expect(events.at(-1)?.type).toBe('done');
  });

  it.each([
    ['steer', 'cancelled', 'steered'],
    ['steer', 'end_turn', 'end_turn'],
    [undefined, 'cancelled', 'cancelled'],
  ])(
    'ends a turn interrupted for %s that the agent reported as %s with stopReason %s',
    async (reason, agentReason, expected) => {
      const { entry, prompt } = sessionEntry();
      const controller = new AbortController();
      // Interrupted while the prompt is in flight.
      prompt.mockImplementation(async () => {
        controller.abort(reason);
        return { stopReason: agentReason };
      });
      sessionMocks.ensureAcpSession.mockResolvedValue(entry);
      const handle = new AcpAgentHandle(spec, {
        recovery: {
          authorizeHistoryLoad: async () => ({
            allowed: true,
            estimatedSize: 0,
          }),
        },
      });
      const events: AgentStreamEvent[] = [];
      const run = handle.run(submission, {
        overlay: emptyAcpOverlay(),
        logger,
        signal: controller.signal,
      });
      for await (const event of run) events.push(event);
      const done = events.find((event) => event.type === 'done');
      expect(done?.type === 'done' && done.data.meta?.stopReason).toBe(
        expected,
      );
    },
  );

  it('passes prompt-response usage to the existing state writer before completion', async () => {
    const { entry, prompt } = sessionEntry();
    const usage = { inputTokens: 3004, outputTokens: 74, totalTokens: 3078 };
    prompt.mockResolvedValue({ stopReason: 'end_turn', usage });
    sessionMocks.ensureAcpSession.mockResolvedValue(entry);
    const handle = new AcpAgentHandle(spec, {
      recovery: {
        authorizeHistoryLoad: async () => ({ allowed: true, estimatedSize: 0 }),
      },
    });
    for await (const event of handle.run(submission, {
      overlay: emptyAcpOverlay(),
      logger,
    })) {
      if (event.type === 'done') {
        expect(sessionMocks.recordPromptUsage).toHaveBeenCalledWith(
          entry,
          usage,
          logger,
        );
        expect(entry.persistedToDisk).toBe(true);
        expect(event.data.meta?.usage).toBeUndefined();
      }
    }
    expect(sessionMocks.recordPromptUsage).toHaveBeenCalledOnce();
  });

  describe('ACP canonical input lowering', () => {
    it('flattens members into one ordered prompt while preserving commands', () => {
      expect(
        lowerAcpInputs([
          {
            type: 'command',
            text: '/review',
            context: [
              { type: 'text', text: 'selection' },
              { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
            ],
          },
        ]),
      ).toEqual({
        blocks: [
          { type: 'text', text: '/review' },
          { type: 'text', text: 'selection' },
          { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
        ],
        serialized: '/review\nselection',
        isCommand: true,
      });
    });
  });

  it.each(['', 'thread_1'])(
    'isolates Job sessions even with a shared durable thread (%j)',
    async (threadId) => {
      const context: AgentCreateContext<AcpDurableState> = {
        recovery: {
          authorizeHistoryLoad: async () => ({
            allowed: true,
            estimatedSize: 0,
          }),
        },
      };
      const first = new AcpAgentHandle(
        { ...spec, workloadType: 'Job', threadId },
        context,
      );
      const second = new AcpAgentHandle(
        { ...spec, workloadType: 'Job', threadId },
        context,
      );
      const { entry, prompt } = sessionEntry();
      sessionMocks.ensureAcpSession.mockResolvedValue(entry);
      const remove = vi.spyOn(acpSessionRegistry, 'remove');
      for (const handle of [first, second, first]) {
        for await (const _event of handle.run(submission, {
          overlay: emptyAcpOverlay(),
          logger,
        })) {
          // Drain both Jobs and prove that the handle retains its own session behavior.
        }
      }
      const ids = sessionMocks.ensureAcpSession.mock.calls.map(
        ([options]) => options.threadId,
      );
      expect(ids[0]).toMatch(/^acp-job-/);
      expect(ids[0]).not.toBe(threadId);
      expect(ids[1]).not.toBe(ids[0]);
      expect(ids[2]).toBe(ids[0]);
      expect(prompt).toHaveBeenCalledTimes(3);
      expect(remove).not.toHaveBeenCalled();
      await first.close();
      expect(remove).toHaveBeenCalledWith('machine-a', ids[0], spec.namespace);
      remove.mockRestore();
    },
  );

  it('falls back only from structured native-resume unavailability', async () => {
    const authorizeHistoryLoad = vi.fn(async () => ({
      allowed: true as const,
      estimatedSize: 100,
    }));
    const { entry, prompt } = sessionEntry();
    sessionMocks.ensureAcpSession
      .mockRejectedValueOnce(
        new AcpServiceError(
          'session_resume_unavailable',
          'native session is gone',
        ),
      )
      .mockResolvedValueOnce(entry);

    const handle = new AcpAgentHandle(
      spec,
      durableContext(authorizeHistoryLoad),
    );
    for await (const _event of handle.run(submission, {
      overlay: emptyAcpOverlay(),
      logger,
    })) {
      // Drain the turn.
    }

    expect(sessionMocks.ensureAcpSession).toHaveBeenCalledTimes(2);
    expect(sessionMocks.ensureAcpSession.mock.calls[0]?.[0]).toMatchObject({
      profileExecutionRevision: 7,
      priorState: {
        driverState: {
          sessionId: 'stale_session',
          initialPreambleDelivered: false,
        },
      },
    });

    expect(sessionMocks.ensureAcpSession.mock.calls[1]?.[0]).toMatchObject({
      profileExecutionRevision: 7,
      priorState: {
        driverState: { initialPreambleDelivered: false },
        metadata: { currentModeId: 'ask' },
      },
      repairFromClosedEntry: false,
    });
    expect(
      sessionMocks.ensureAcpSession.mock.calls[1]?.[0]?.priorState?.driverState,
    ).not.toHaveProperty('sessionId');
    expect(authorizeHistoryLoad).toHaveBeenCalledWith({
      mode: 'recover',
      turns: [
        {
          ...foldedTurn,
          request: {
            ...foldedTurn.request,
            rendered: [{ type: 'text', text: 'earlier question' }],
          },
        },
      ],
    });
    expect(prompt.mock.calls[0]?.[1]).toEqual([
      expect.objectContaining({
        type: 'text',
        text: expect.stringContaining(
          '"rendered":[{"type":"text","text":"earlier question"}]',
        ),
      }),
      { type: 'text', text: 'current request' },
    ]);
  });

  it.each([true, false])('guards history (closed: %s)', async (closed) => {
    const { entry, prompt } = sessionEntry(closed);
    entry.persistedToDisk = true;
    acpSessionRegistry.set('machine-a', spec.threadId, entry);
    const failure = new AcpServiceError(
      'session_resume_unavailable',
      'native session is gone',
    );
    sessionMocks.ensureAcpSession.mockRejectedValueOnce(failure);
    const authorizeHistoryLoad = vi.fn(async () => ({
      allowed: true,
      estimatedSize: 0,
    }));
    const handle = new AcpAgentHandle(
      spec,
      durableContext(authorizeHistoryLoad),
      {
        getIdleTimeoutSecs: () => {
          Object.defineProperty(entry.client, 'isClosed', { value: true });
          return 600;
        },
      },
    );
    await expect(
      handle.run(submission, { overlay: emptyAcpOverlay(), logger }).next(),
    ).rejects.toBe(failure);
    expect(sessionMocks.ensureAcpSession).toHaveBeenCalledOnce();
    expect(authorizeHistoryLoad).not.toHaveBeenCalled();
    expect(prompt).not.toHaveBeenCalled();
    expect(
      acpSessionRegistry.get('machine-a', spec.threadId, spec.namespace),
    ).toBe(entry);
  });

  it('omits historical image bodies from the text replay', async () => {
    const imageData = 'aGVsbG8='.repeat(2_000);
    const imageTurn: AgentTurn = {
      ...foldedTurn,
      request: {
        type: 'user_text',
        content: 'earlier question',
        rendered: [
          {
            type: 'parts',
            parts: [
              { type: 'text', text: 'inspect this image' },
              { type: 'image', data: imageData, mimeType: 'image/png' },
            ],
          },
        ],
      },
    };
    const authorizeHistoryLoad = vi.fn(async () => ({
      allowed: true as const,
      estimatedSize: 100,
    }));
    const { entry, prompt } = sessionEntry();
    sessionMocks.ensureAcpSession
      .mockRejectedValueOnce(
        new AcpServiceError(
          'session_resume_unavailable',
          'native session is gone',
        ),
      )
      .mockResolvedValueOnce(entry);

    const handle = new AcpAgentHandle(
      spec,
      durableContext(authorizeHistoryLoad, [imageTurn]),
    );
    for await (const _event of handle.run(submission, {
      overlay: emptyAcpOverlay(),
      logger,
    })) {
      // Drain the turn.
    }

    const authorized = JSON.stringify(
      authorizeHistoryLoad.mock.calls[0]?.[0]?.turns,
    );
    expect(authorized).not.toContain(imageData);
    expect(authorized).toContain('image omitted from text-only history replay');

    const historyBlock = prompt.mock.calls[0]?.[1]?.[0] as { text: string };
    expect(historyBlock.text).not.toContain(imageData);
    expect(historyBlock.text).toContain('inspect this image');
    expect(historyBlock.text).toContain(
      'image omitted from text-only history replay',
    );
  });

  it('keeps native recovery and history fallback in one Handle singleflight', async () => {
    let authorizeFallback: (() => void) | undefined;
    const authorizeHistoryLoad = vi.fn(
      () =>
        new Promise<{ allowed: true; estimatedSize: number }>((resolve) => {
          authorizeFallback = () =>
            resolve({ allowed: true, estimatedSize: 100 });
        }),
    );
    const { entry } = sessionEntry();
    sessionMocks.ensureAcpSession
      .mockRejectedValueOnce(
        new AcpServiceError(
          'session_resume_unavailable',
          'native session is gone',
        ),
      )
      .mockResolvedValueOnce(entry);
    const handle = new AcpAgentHandle(
      spec,
      durableContext(authorizeHistoryLoad),
    );

    const first = handle
      .run(submission, { overlay: emptyAcpOverlay(), logger })
      .next();
    await vi.waitFor(() => {
      expect(authorizeHistoryLoad).toHaveBeenCalledOnce();
    });
    const second = handle
      .run(submission, { overlay: emptyAcpOverlay(), logger })
      .next();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(sessionMocks.ensureAcpSession).toHaveBeenCalledOnce();
    authorizeFallback?.();
    await Promise.all([first, second]);
    expect(sessionMocks.ensureAcpSession).toHaveBeenCalledTimes(2);
    expect(authorizeHistoryLoad).toHaveBeenCalledOnce();
  });

  it('keeps unrelated spawn failures hard', async () => {
    const authorizeHistoryLoad = vi.fn();
    sessionMocks.ensureAcpSession.mockRejectedValueOnce(
      new AcpServiceError('spawn_failed', 'worker rejected spawn'),
    );
    const handle = new AcpAgentHandle(
      spec,
      durableContext(authorizeHistoryLoad),
    );

    await expect(
      handle
        .run(submission, {
          overlay: emptyAcpOverlay(),
          logger,
        })
        .next(),
    ).rejects.toMatchObject({ code: 'spawn_failed' });
    expect(sessionMocks.ensureAcpSession).toHaveBeenCalledTimes(1);
    expect(authorizeHistoryLoad).not.toHaveBeenCalled();
  });

  it('rejects control operations while the underlying session is suspended', async () => {
    const setSessionMode = vi.fn();
    acpSessionRegistry.set('machine-a', spec.threadId, {
      ...sessionEntry().entry,
      agentletId: 'machine-a',
      threadId: spec.threadId,
      client: {
        isClosed: true,
        shutdown: vi.fn(),
        setSessionMode,
      },
    } as unknown as AcpSessionEntry);
    const handle = new AcpAgentHandle(spec, {
      recovery: {
        authorizeHistoryLoad: vi.fn(),
      },
    });

    await expect(
      handle.control({ type: 'set_mode', data: { modeId: 'plan' } }),
    ).resolves.toEqual({
      ok: false,
      error: `ACP session is suspended for thread ${spec.threadId}; send a message to reconnect`,
      code: 'session_suspended',
    });
    expect(setSessionMode).not.toHaveBeenCalled();
  });

  it('does not dispatch a prompt when aborted during session bootstrap', async () => {
    const { entry, prompt } = sessionEntry();
    let finishBootstrap: ((entry: AcpSessionEntry) => void) | undefined;
    sessionMocks.ensureAcpSession.mockImplementationOnce(
      () =>
        new Promise<AcpSessionEntry>((resolve) => {
          finishBootstrap = resolve;
        }),
    );
    const controller = new AbortController();
    const handle = new AcpAgentHandle(spec, {
      recovery: {
        authorizeHistoryLoad: vi.fn(async () => ({
          allowed: true as const,
          estimatedSize: 0,
        })),
      },
    });

    const next = handle
      .run(submission, {
        overlay: emptyAcpOverlay(),
        signal: controller.signal,
        logger,
      })
      .next();
    await vi.waitFor(() => {
      expect(sessionMocks.ensureAcpSession).toHaveBeenCalledOnce();
    });
    controller.abort();
    finishBootstrap?.(entry);

    await expect(next).resolves.toEqual({ done: true, value: undefined });
    expect(prompt).not.toHaveBeenCalled();
    expect(sessionMocks.reportEntryState).not.toHaveBeenCalled();
  });

  it('persists a command-created session without consuming its preamble', async () => {
    const { entry, prompt } = sessionEntry();
    sessionMocks.ensureAcpSession.mockResolvedValue(entry);
    const handle = new AcpAgentHandle(
      {
        ...spec,
        spec: { ...spec.spec, initialPreamble: ['SYSTEM'] },
      },
      {
        recovery: {
          authorizeHistoryLoad: vi.fn(async () => ({
            allowed: true as const,
            estimatedSize: 0,
          })),
        },
      },
    );

    for await (const _event of handle.run(
      {
        type: 'huabu.chat',
        content: {},
        rendered: [{ type: 'command', text: '/compact', context: [] }],
      },
      { overlay: emptyAcpOverlay(), logger },
    )) {
      // Drain the command turn.
    }

    expect(prompt.mock.calls[0]?.[1]).toEqual([
      { type: 'text', text: '/compact' },
    ]);
    expect(entry.persistedToDisk).toBe(true);
    expect(entry.initialPreambleDelivered).toBe(false);

    for await (const _event of handle.run(
      {
        type: 'huabu.chat',
        content: {},
        rendered: [{ type: 'text', text: 'hello' }],
      },
      { overlay: emptyAcpOverlay(), logger },
    )) {
      // Drain the ordinary turn.
    }

    expect(prompt.mock.calls[1]?.[1]).toEqual([
      { type: 'text', text: 'SYSTEM' },
      { type: 'text', text: 'hello' },
    ]);
    expect(entry.initialPreambleDelivered).toBe(true);
    expect(sessionMocks.reportEntryState).toHaveBeenCalledTimes(4);
  });
});
