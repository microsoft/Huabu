// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it, vi } from 'vitest';

vi.mock('../workspace/paths.js', async (importOriginal) => {
  const paths = await importOriginal<typeof workspacePaths>();
  const { getWorkspaceHandle } = await import('../workspace.js');
  return {
    ...paths,
    // Unit service cases have no storage backend; preserve the production
    // owner/empty-Space identity while integration suites cover real roots.
    canvasAcpNamespace: (canvasId: string) => ({
      name: canvasId,
      ...(canvasId && getWorkspaceHandle()
        ? { ownerId: getWorkspaceHandle()?.workspaceId }
        : {}),
    }),
  };
});

vi.mock('./memory/index.js', () => ({
  readWorkspaceMemory: () => '',
}));

import {
  createChatSubmission,
  createInteractiveViewSubmission,
} from './agenetes/handle.js';
import { AgentThreadResolutionError } from './agent-thread-resolver.js';
import {
  AgentThreadBusyError,
  AgentThreadService,
  externalBindingFromWorkloadSpec,
  spacePromptFromWorkloadSpec,
} from './agent-thread.service.js';
import { acquireAgentTurn } from './turn-lease.js';
import {
  openPersonalSettings,
  useCaller,
} from '../identity/personal-settings.js';
import { runInWorkspace } from '../workspace/context.js';

import type * as workspacePaths from '../workspace/paths.js';
import type { AcpHandle, AcpWorkloadSpec } from './agenetes/drivers.js';
import type {
  AgentNodeTarget,
  FixedAgentNodeTarget,
} from './agent-thread-resolver.js';
import type { runAgent, StreamEvent } from './agent.service.js';
import type { ChatEnvelope } from './conversation/envelope.js';
import type {
  AgentBinding,
  AgentStreamEvent,
  AgentTurnAccepted,
  CanvasNodeId,
} from '@huabu/shared';
import type { FastifyBaseLogger } from 'fastify';

const ENVELOPE: ChatEnvelope = {
  user: { text: 'Investigate this', attachments: [] },
  skills: { invokedIds: [], resolved: [] },
  focus: {
    selection: {
      refs: [],
      selectedIds: [],
      imageAttachments: [],
      snapshotAttachments: [],
    },
  },
};

const TARGET: FixedAgentNodeTarget = {
  canvasId: 'canvas-a',
  nodeId: 'node-agent' as CanvasNodeId,
  threadId: 'thread-a',
  agentBinding: {
    kind: 'external',
    profileId: 'profile-fixed',
    alias: 'Fixed Agent',
  },
  launchOverrides: {
    workingDirPath: '/task/work',
    additionalInitialPreamble: 'Task constraints',
  },
  status: 'idle',
  content: '',
};

const SELECTABLE_TARGET: AgentNodeTarget = {
  canvasId: 'canvas-a',
  nodeId: 'node-selectable' as CanvasNodeId,
  threadId: 'thread-a',
};

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  trace: vi.fn(),
  silent: vi.fn(),
  child: vi.fn(),
  level: 'info',
} as unknown as FastifyBaseLogger;

async function* events(
  values: AgentStreamEvent[],
): AsyncGenerator<AgentStreamEvent, void> {
  for (const value of values) yield value;
}

function createHarness(options?: {
  agentTarget?: AgentNodeTarget | null;
  target?: FixedAgentNodeTarget | null;
  busy?: boolean;
  externalEvents?: AgentStreamEvent[];
  startError?: Error;
  finishError?: Error;
  persistedBinding?: Extract<AgentBinding, { kind: 'external' }> | null;
  persistedSpacePrompt?: { realised: boolean; markdown?: string };
  collectedSpacePrompt?: string;
  canonicalBinding?: AgentBinding;
  acceptance?: AgentTurnAccepted;
  beforeTurnStarted?: () => Promise<void>;
  skipTurnStarted?: boolean;
  internalGate?: Promise<void>;
  internalEvents?: StreamEvent[];
  persistedRequestAccepted?: boolean;
  realTurnLease?: boolean;
}) {
  const release = vi.fn();
  const startLifecycle = options?.startError
    ? vi.fn().mockRejectedValue(options.startError)
    : vi.fn().mockResolvedValue(undefined);
  const finishLifecycle = options?.finishError
    ? vi.fn().mockRejectedValue(options.finishError)
    : vi.fn().mockResolvedValue(undefined);
  const failLifecycle = vi.fn().mockResolvedValue(undefined);
  const approvalLifecycle = vi.fn().mockResolvedValue(undefined);
  /** Whether the thread has an unanswered permission request. */
  const pendingPermissions = { value: false };
  const runExternal = vi.fn(
    (runOptions: {
      onTurnStarted?: (acceptance?: AgentTurnAccepted) => void;
    }) => {
      runOptions.onTurnStarted?.(options?.acceptance);
      return events(
        options?.externalEvents ?? [
          { type: 'text_delta', data: { content: 'Result' } },
          { type: 'done', data: { message: 'Done' } },
        ],
      );
    },
  );
  const runInternal = vi.fn(
    (runOptions: {
      onTurnStarted?: (acceptance?: AgentTurnAccepted) => void;
    }) => {
      async function* emptyInternalStream(): ReturnType<typeof runAgent> {
        await options?.beforeTurnStarted?.();
        if (!options?.skipTurnStarted) {
          runOptions.onTurnStarted?.(options?.acceptance);
        }
        await options?.internalGate;
        yield* options?.internalEvents ?? [];
        return [];
      }
      return emptyInternalStream();
    },
  );
  const collectSpacePrompt = vi.fn().mockResolvedValue({
    markdown: options?.collectedSpacePrompt ?? 'Space prompt',
    diagnostics: {
      includedFrameIds: ['frame-prompt'],
      includedNodeIds: ['text-prompt'],
      omittedUnsupportedIds: [],
      omittedEmptyTextIds: [],
      omittedMissingIds: [],
      omittedBudgetNodeIds: [],
      truncatedNoteIds: [],
      truncated: false,
    },
  });
  const realizeExternal = vi.fn(
    async ({
      requestedBinding,
      fixedTarget,
    }: {
      agentTarget?: AgentNodeTarget | null;
      requestedBinding?: Extract<AgentBinding, { kind: 'external' }>;
      fixedTarget?: FixedAgentNodeTarget | null;
    }) => {
      const binding =
        fixedTarget?.agentBinding.kind === 'external'
          ? fixedTarget.agentBinding
          : requestedBinding;
      if (!binding) throw new Error('Missing external binding');
      return {
        binding,
        fixedTarget: fixedTarget ?? null,
        spec: {} as AcpWorkloadSpec,
        handle: {} as AcpHandle,
      };
    },
  );
  const service = new AgentThreadService({
    hasAcceptedRequest: vi.fn(
      async () => options?.persistedRequestAccepted ?? false,
    ),
    resolveAgentNode: async () =>
      options && 'agentTarget' in options
        ? (options.agentTarget ?? null)
        : options && 'target' in options
          ? (options.target ?? null)
          : TARGET,
    resolveFixedAgentNode: async () =>
      options && 'target' in options ? (options.target ?? null) : TARGET,
    resolvePersistedExternalBinding: () =>
      options && 'persistedBinding' in options
        ? (options.persistedBinding ?? null)
        : null,
    resolvePersistedSpacePrompt: () =>
      options?.persistedSpacePrompt ?? { realised: false },
    collectSpacePrompt,
    realizeExternal,
    waitForTurnRelease: vi.fn().mockResolvedValue(undefined),
    acquireTurn: options?.realTurnLease
      ? acquireAgentTurn
      : vi.fn(() => (options?.busy ? null : release)),
    startLifecycle,
    finishLifecycle,
    failLifecycle,
    approvalLifecycle,
    hasPendingPermissions: () => pendingPermissions.value,
    runExternal,
    runInternal,
    closeHandle: vi.fn(),
    confirmBinding: options?.canonicalBinding
      ? vi.fn().mockResolvedValue(options.canonicalBinding)
      : undefined,
  });
  return {
    service,
    release,
    startLifecycle,
    finishLifecycle,
    failLifecycle,
    approvalLifecycle,
    pendingPermissions,
    runExternal,
    runInternal,
    collectSpacePrompt,
    realizeExternal,
  };
}

function invocationOptions() {
  return {
    threadId: 'thread-a',
    canvasId: 'canvas-a',
    content: 'Investigate this',
    mode: 'ask' as const,
    envelope: ENVELOPE,
    requestBinding: {
      kind: 'external' as const,
      profileId: 'profile-fixed',
      alias: 'Fixed Agent',
    },
    fixedTarget: TARGET,
    signal: new AbortController().signal,
    logger,
  };
}

describe('AgentThreadService', () => {
  it('does not confirm external delivery at turn_start or wait for the answer after agent activity', async () => {
    const h = createHarness({
      acceptance: { threadId: 'thread-a', turnStartSeq: 1 },
    });
    vi.spyOn(h.service.inbox.store, 'get').mockResolvedValue(null);
    let release!: () => void;
    const startup = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.runExternal.mockImplementationOnce(async function* ({
      onTurnStarted,
    }): AsyncGenerator<AgentStreamEvent, void> {
      onTurnStarted?.({ threadId: 'thread-a', turnStartSeq: 1 });
      await startup;
      yield { type: 'text_delta', data: { content: 'Working' } };
      yield { type: 'done', data: { message: 'Done' } };
    });
    const turn = await h.service.invoke({
      ...invocationOptions(),
      requestId: 'request-a',
    });
    const first = turn.events.next();
    await turn.acceptance;
    const status = () =>
      h.service.messageStatus('canvas-a', 'thread-a', 'request-a', 'delivery');
    expect((await status()).status).toBe('dispatching');
    release();
    await first;
    expect((await status()).status).toBe('accepted');
    await turn.events.return();
    await turn.dispose();
  });

  it.each([true, false])(
    'reconciles an inactive request from durable history: accepted=%s',
    async (accepted) => {
      const h = createHarness({ persistedRequestAccepted: accepted });
      await expect(
        h.service.stopAndWait('thread-a', 'canvas-a', 'request-a'),
      ).resolves.toEqual({
        stopped: false,
        acceptance: null,
        request: { id: 'request-a', accepted },
      });
    },
  );

  it('fences a delayed POST after Stop but leaves other request and Canvas identities alone', async () => {
    const h = createHarness();
    await h.service.stopAndWait('thread-a', 'canvas-a', 'request-a');
    const delayed = h.service.beginPreparation(
      'thread-a',
      'canvas-a',
      'request-a',
    );
    const next = h.service.beginPreparation(
      'thread-a',
      'canvas-a',
      'request-b',
    );
    const otherCanvas = h.service.beginPreparation(
      'thread-a',
      'canvas-b',
      'request-a',
    );
    expect(delayed.signal.aborted).toBe(true);
    expect(next.signal.aborted).toBe(false);
    expect(otherCanvas.signal.aborted).toBe(false);
    await expect(
      h.service.invoke({
        ...invocationOptions(),
        requestId: 'request-a',
        signal: delayed.signal,
      }),
    ).rejects.toThrow();
    expect(h.runExternal).not.toHaveBeenCalled();
    delayed.finish();
    next.finish();
    otherCanvas.finish();
  });

  it('does not stop a replacement request when an older Stop arrives late', async () => {
    const h = createHarness();
    const invocation = await h.service.invoke({
      ...invocationOptions(),
      requestId: 'request-new',
    });
    await expect(
      h.service.stopAndWait('thread-a', 'canvas-a', 'request-old'),
    ).resolves.toMatchObject({
      stopped: false,
      request: { id: 'request-old', accepted: false },
    });
    expect(invocation.signal.aborted).toBe(false);
    await invocation.dispose();
  });

  it.each([
    [undefined, false],
    ['steer', true],
  ] as const)(
    'aborts the run as a steer only when the stop reason is %s',
    async (reason, expected) => {
      const h = createHarness();
      const invocation = await h.service.invoke({
        ...invocationOptions(),
        requestId: 'request-a',
      });
      await h.service.stopAndWait('thread-a', 'canvas-a', 'request-a', reason);
      expect(invocation.signal.aborted).toBe(true);
      expect(invocation.signal.reason === 'steer').toBe(expected);
      await invocation.dispose();
    },
  );

  it.each([undefined, 'canvas-a', 'canvas-b'])(
    'fences delayed preparation and invocation in %s after a wildcard Stop',
    async (canvasId) => {
      const h = createHarness();
      await h.service.stopAndWait('thread-a', undefined, 'request-a');
      const delayed = h.service.beginPreparation(
        'thread-a',
        canvasId,
        'request-a',
      );
      const next = h.service.beginPreparation(
        'thread-a',
        canvasId,
        'request-b',
      );
      const otherThread = h.service.beginPreparation(
        'thread-b',
        canvasId,
        'request-a',
      );
      expect(delayed.signal.aborted).toBe(true);
      expect(next.signal.aborted).toBe(false);
      expect(otherThread.signal.aborted).toBe(false);
      await expect(
        h.service.invoke({
          ...invocationOptions(),
          canvasId,
          requestId: 'request-a',
        }),
      ).rejects.toThrow('stopped before execution');
      expect(h.runExternal).not.toHaveBeenCalled();
      delayed.finish();
      next.finish();
      otherThread.finish();
    },
  );

  it('keeps a cancel-before-POST legacy tombstone inside its current Workspace', async () => {
    const h = createHarness();
    const inWorkspace = <T>(id: string, operation: () => T): T =>
      runInWorkspace(
        { handle: { workspaceId: id, name: id }, path: null },
        operation,
      );
    await inWorkspace('workspace-a', () =>
      h.service.stopAndWait('thread-a', undefined, 'request-a'),
    );
    const other = inWorkspace('workspace-b', () =>
      h.service.beginPreparation('thread-a', 'canvas-a', 'request-a'),
    );
    const delayed = inWorkspace('workspace-a', () =>
      h.service.beginPreparation('thread-a', 'canvas-a', 'request-a'),
    );
    try {
      expect(other.signal.aborted).toBe(false);
      expect(delayed.signal.aborted).toBe(true);
      const invocation = await inWorkspace('workspace-b', () =>
        h.service.invoke({ ...invocationOptions(), requestId: 'request-a' }),
      );
      expect(invocation.signal.aborted).toBe(false);
      await invocation.dispose();
      await expect(
        inWorkspace('workspace-a', () =>
          h.service.invoke({ ...invocationOptions(), requestId: 'request-a' }),
        ),
      ).rejects.toThrow('stopped before execution');
    } finally {
      other.finish();
      delayed.finish();
    }
  });

  it('cancels a matching preparation in any Canvas without cancelling a newer request', async () => {
    const h = createHarness();
    const pending = h.service.beginPreparation('thread-a', 'canvas-a', 'old');
    const next = h.service.beginPreparation('thread-a', 'canvas-a', 'new');
    await expect(
      h.service.stopAndWait('thread-a', undefined, 'old'),
    ).resolves.toMatchObject({
      stopped: true,
      request: { id: 'old', accepted: false },
    });
    expect(pending.signal.aborted).toBe(true);
    expect(next.signal.aborted).toBe(false);
    pending.finish();
    next.finish();
  });

  it.each([false, true])(
    'reconciles persisted acceptance (%s) when a wildcard Stop cancels a matching invocation before dispatch',
    async (accepted) => {
      const h = createHarness({ persistedRequestAccepted: accepted });
      const invocation = await h.service.invoke({
        ...invocationOptions(),
        requestId: 'request-a',
      });
      try {
        await expect(
          h.service.stopAndWait('thread-a', undefined, 'request-a'),
        ).resolves.toMatchObject({
          stopped: true,
          request: { id: 'request-a', accepted },
        });
        expect(invocation.signal.aborted).toBe(true);
      } finally {
        await invocation.dispose();
      }
    },
  );

  it('fences a disconnected preparation even after it leaves the pending registry', async () => {
    const h = createHarness();
    const preparation = h.service.beginPreparation(
      'thread-a',
      'canvas-a',
      'request-a',
    );
    preparation.finish();
    await h.service.stopAndWait('thread-a', 'canvas-a', 'request-a');
    expect(preparation.signal.aborted).toBe(false);
    await expect(
      h.service.invoke({
        ...invocationOptions(),
        requestId: 'request-a',
        signal: preparation.signal,
      }),
    ).rejects.toThrow('stopped before execution');
    expect(h.runExternal).not.toHaveBeenCalled();
  });

  it('forwards verified external Ink events without publishing chat text', async () => {
    const h = createHarness({
      externalEvents: [
        { type: 'text_delta', data: { content: 'Let me investigate.' } },
        {
          type: 'tool_call',
          data: { toolCallId: 'read-1', title: 'read', status: 'completed' },
        },
        { type: 'text_delta', data: { content: 'Here are ' } },
        { type: 'text_delta', data: { content: 'the findings.' } },
        { type: 'done', data: { message: 'Done' } },
      ],
    });
    const envelope: ChatEnvelope = {
      ...ENVELOPE,
      user: { ...ENVELOPE.user, inputKind: 'ink-intent' },
    };
    const invocation = await h.service.invoke({
      ...invocationOptions(),
      envelope,
      submission: createChatSubmission(envelope, [
        { type: 'text', text: 'Input' },
      ]),
    });
    const received: AgentStreamEvent[] = [];
    for await (const event of invocation.events) received.push(event);
    expect(received.at(-1)?.type).toBe('done');
    expect(h.finishLifecycle).toHaveBeenCalledOnce();
  });

  it('does not report durable acceptance for an Ink turn that never starts', async () => {
    const h = createHarness({
      target: {
        ...TARGET,
        agentBinding: { kind: 'internal' },
        agentMode: 'operate',
      },
      skipTurnStarted: true,
    });
    const envelope: ChatEnvelope = {
      ...ENVELOPE,
      user: { ...ENVELOPE.user, inputKind: 'ink-intent' },
    };
    const invocation = await h.service.invoke({
      ...invocationOptions(),
      envelope,
      requestBinding: { kind: 'internal' },
      submission: createChatSubmission(envelope, [
        { type: 'text', text: 'Input' },
      ]),
    });
    for await (const _event of invocation.events) {
      /* Drain the server-owned invocation. */
    }
    expect(await invocation.acceptance).toBeNull();
  });

  it.each(['operate'] as const)(
    'delivers built-in %s Ink without altering its scope',
    async (mode) => {
      const h = createHarness({
        target: {
          ...TARGET,
          agentBinding: { kind: 'internal' },
          agentMode: mode,
        },
        internalEvents: [
          {
            type: 'text_delta',
            data: { content: 'A complete discussion answer.' },
          },
          { type: 'done', data: { message: 'Done' } },
        ],
      });
      const envelope: ChatEnvelope = {
        ...ENVELOPE,
        user: { ...ENVELOPE.user, inputKind: 'ink-intent' },
      };
      const invocation = await h.service.invoke({
        ...invocationOptions(),
        mode,
        requestBinding: { kind: 'internal' },
        envelope,
        submission: createChatSubmission(envelope, [
          { type: 'text', text: 'Input' },
        ]),
      });
      for await (const _event of invocation.events) {
        /* Drain the server-owned invocation. */
      }
      expect(h.runInternal).toHaveBeenCalledWith(
        expect.objectContaining({ scope: mode }),
      );
      expect(h.finishLifecycle).toHaveBeenCalledOnce();
    },
  );

  it('forwards successful driver completion for Ink and ordinary Chat', async () => {
    for (const inputKind of ['ink-intent', undefined] as const) {
      const h = createHarness();
      const envelope: ChatEnvelope = {
        ...ENVELOPE,
        user: { ...ENVELOPE.user, inputKind },
      };
      const invocation = await h.service.invoke({
        ...invocationOptions(),
        envelope,
        submission: createChatSubmission(envelope, [
          { type: 'text', text: 'Input' },
        ]),
      });
      const received: AgentStreamEvent[] = [];
      for await (const event of invocation.events) received.push(event);
      expect(received.at(-1)?.type).toBe('done');
      expect(h.finishLifecycle).toHaveBeenCalledOnce();
    }
  });

  it('projects a Canvas delivery failure as an error and never forwards successful done', async () => {
    const h = createHarness({
      externalEvents: [
        { type: 'error', data: { error: 'No visible Canvas result' } },
      ],
    });
    const envelope: ChatEnvelope = {
      ...ENVELOPE,
      user: { ...ENVELOPE.user, inputKind: 'ink-intent' },
    };
    const invocation = await h.service.invoke({
      ...invocationOptions(),
      envelope,
      submission: createChatSubmission(envelope, [
        { type: 'text', text: 'Input' },
      ]),
    });
    const received: AgentStreamEvent[] = [];
    for await (const event of invocation.events) received.push(event);
    expect(received.some((event) => event.type === 'done')).toBe(false);
    expect(h.failLifecycle).toHaveBeenCalledWith(
      TARGET,
      'No visible Canvas result',
      expect.any(String),
      { consumePendingInkIntentLabel: true },
    );
    expect(h.release).toHaveBeenCalledOnce();
  });

  it('marks the node while a permission request is open and clears it on the next event after the answer', async () => {
    const h = createHarness({
      agentTarget: TARGET,
      externalEvents: [
        { type: 'permission_request', data: {} },
        { type: 'text_delta', data: { content: 'Still waiting' } },
        { type: 'text_delta', data: { content: 'Answered' } },
        { type: 'done', data: { message: 'Done' } },
      ] as AgentStreamEvent[],
    });
    const invocation = await h.service.invoke(invocationOptions());
    const seen: boolean[][] = [];
    for await (const event of invocation.events) {
      seen.push(h.approvalLifecycle.mock.calls.map((call) => call[2]));
      if (event.type === 'permission_request')
        h.pendingPermissions.value = true;
      if (event.type === 'text_delta' && event.data.content === 'Still waiting')
        h.pendingPermissions.value = false;
    }
    expect(seen).toEqual([[true], [true], [true, false], [true, false]]);
    expect(h.approvalLifecycle).toHaveBeenCalledWith(
      TARGET,
      expect.any(String),
      true,
    );
  });

  it('writes the mark again on the next event after a write failed', async () => {
    const h = createHarness({
      agentTarget: TARGET,
      externalEvents: [
        { type: 'permission_request', data: {} },
        { type: 'text_delta', data: { content: 'Still waiting' } },
        { type: 'text_delta', data: { content: 'Answered' } },
        { type: 'text_delta', data: { content: 'Going on' } },
        { type: 'done', data: { message: 'Done' } },
      ] as AgentStreamEvent[],
    });
    // The first set and the first clear both fail.
    h.approvalLifecycle
      .mockRejectedValueOnce(new Error('write failed'))
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('write failed'))
      .mockResolvedValueOnce(undefined);
    const invocation = await h.service.invoke(invocationOptions());
    const seen: boolean[][] = [];
    for await (const event of invocation.events) {
      seen.push(h.approvalLifecycle.mock.calls.map((call) => call[2]));
      if (event.type === 'permission_request')
        h.pendingPermissions.value = true;
      if (event.type === 'text_delta' && event.data.content === 'Still waiting')
        h.pendingPermissions.value = false;
    }
    expect(seen.slice(0, 4)).toEqual([
      [true],
      [true, true],
      [true, true, false],
      [true, true, false, false],
    ]);
  });

  it('clears the mark as soon as the request is answered', async () => {
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const h = createHarness({ agentTarget: TARGET });
    h.runExternal.mockImplementation(async function* () {
      yield { type: 'permission_request', data: {} } as AgentStreamEvent;
      await gate;
      yield { type: 'done', data: { message: 'Done' } } as AgentStreamEvent;
    } as never);
    const invocation = await h.service.invoke(invocationOptions());
    const iterator = invocation.events[Symbol.asyncIterator]();
    h.pendingPermissions.value = true;
    await iterator.next();
    await h.service.permissionAnswered('thread-a', 'canvas-a');
    expect(h.approvalLifecycle).toHaveBeenCalledTimes(1);

    h.pendingPermissions.value = false;
    await h.service.permissionAnswered('thread-a', 'canvas-a');
    expect(h.approvalLifecycle).toHaveBeenLastCalledWith(
      TARGET,
      expect.any(String),
      false,
    );
    release();
    while (!(await iterator.next()).done);
  });

  it('preserves an external Ink permission failure', async () => {
    const h = createHarness({
      externalEvents: [
        { type: 'error', data: { error: 'Write permission denied' } },
      ],
    });
    const envelope: ChatEnvelope = {
      ...ENVELOPE,
      user: { ...ENVELOPE.user, inputKind: 'ink-intent' },
    };
    const invocation = await h.service.invoke({
      ...invocationOptions(),
      envelope,
      submission: createChatSubmission(envelope, [
        { type: 'text', text: 'Input' },
      ]),
    });
    const received: AgentStreamEvent[] = [];
    for await (const event of invocation.events) received.push(event);
    expect(received.some((event) => event.type === 'done')).toBe(false);
    expect(h.finishLifecycle).not.toHaveBeenCalled();
    expect(h.failLifecycle).toHaveBeenCalledWith(
      TARGET,
      'Write permission denied',
      expect.any(String),
      { consumePendingInkIntentLabel: true },
    );
  });

  it.each([
    { mode: 'ask', invocationToken: undefined, expectedMode: 'ask' },
    { mode: 'operate', invocationToken: undefined, expectedMode: 'ask' },
    { mode: 'ask', invocationToken: 'previous-turn', expectedMode: 'ask' },
    {
      mode: 'operate',
      invocationToken: 'previous-turn',
      expectedMode: 'operate',
    },
  ] as const)(
    'rejects Ink for an internal Ask target without upgrading it: %j',
    async ({ mode, invocationToken }) => {
      const target: FixedAgentNodeTarget = {
        ...TARGET,
        agentBinding: { kind: 'internal' },
        agentMode: 'ask',
        invocationToken,
      };
      const h = createHarness({ target });
      const envelope: ChatEnvelope = {
        ...ENVELOPE,
        user: { ...ENVELOPE.user, inputKind: 'ink-intent' },
      };
      await expect(
        h.service.invoke({
          ...invocationOptions(),
          mode,
          requestBinding: { kind: 'internal' },
          envelope,
          submission: createChatSubmission(envelope, [
            { type: 'text', text: 'Prepared Ink request' },
          ]),
        }),
      ).rejects.toThrow('Choose Agent instead of Chat');
      expect(h.runInternal).not.toHaveBeenCalled();
      expect(h.realizeExternal).not.toHaveBeenCalled();
      expect(h.release).toHaveBeenCalledOnce();
      expect(h.service.isActive('thread-a', 'canvas-a')).toBe(false);
      expect(h.failLifecycle).toHaveBeenCalledOnce();
      expect(target.agentMode).toBe('ask');
    },
  );

  it.each(['ink-intent', 'selection-intent'] as const)(
    'rejects a live Ask mode acquired while the deferred %s envelope was pending',
    async (inputKind) => {
      const target: FixedAgentNodeTarget = {
        ...TARGET,
        agentBinding: { kind: 'internal' },
        agentMode: 'operate',
      };
      const options = { target, agentTarget: target };
      const h = createHarness(options);
      let startPreparation!: () => void;
      const preparing = new Promise<void>((resolve) => {
        startPreparation = resolve;
      });
      let finishPreparation!: (envelope: ChatEnvelope) => void;
      const pending = new Promise<ChatEnvelope>((resolve) => {
        finishPreparation = resolve;
      });
      const envelope: ChatEnvelope = {
        ...ENVELOPE,
        user: { ...ENVELOPE.user, inputKind },
      };
      const invocation = h.service.invoke({
        ...invocationOptions(),
        mode: 'operate',
        requestBinding: { kind: 'internal' },
        envelope: () => {
          startPreparation();
          return pending;
        },
        submission: createChatSubmission(envelope),
      });
      const rejected = expect(invocation).rejects.toThrow(
        'Choose Agent instead of Chat',
      );
      await preparing;
      options.agentTarget = { ...target, agentMode: 'ask' };
      finishPreparation(envelope);
      await rejected;
      expect(target.agentMode).toBe('operate');
      expect(h.runInternal).not.toHaveBeenCalled();
      expect(h.release).toHaveBeenCalledOnce();
      expect(h.failLifecycle).toHaveBeenCalledOnce();
      expect(h.service.isActive('thread-a', 'canvas-a')).toBe(false);
    },
  );

  it('rejects Ink to an unanchored Ask conversation without upgrading its mode', async () => {
    const h = createHarness({ target: null });
    const envelope: ChatEnvelope = {
      ...ENVELOPE,
      user: { ...ENVELOPE.user, inputKind: 'ink-intent' },
    };
    await expect(
      h.service.invoke({
        ...invocationOptions(),
        fixedTarget: null,
        requestBinding: { kind: 'internal' },
        envelope,
        submission: createChatSubmission(envelope, [
          { type: 'text', text: 'Prepared Ink request' },
        ]),
      }),
    ).rejects.toThrow('Choose Agent instead of Chat');
    expect(h.runInternal).not.toHaveBeenCalled();
    expect(h.realizeExternal).not.toHaveBeenCalled();
  });

  it.each(['ask', 'operate'] as const)(
    'admits external Ink without changing its binding under the %s UI mode',
    async (mode) => {
      const h = createHarness();
      const envelope: ChatEnvelope = {
        ...ENVELOPE,
        user: { ...ENVELOPE.user, inputKind: 'ink-intent' },
      };
      const invocation = await h.service.invoke({
        ...invocationOptions(),
        mode,
        envelope,
        submission: createChatSubmission(envelope, [
          { type: 'text', text: 'Prepared external Ink request' },
        ]),
      });
      for await (const _event of invocation.events) {
        // Drain the canonical invocation stream.
      }
      expect(invocation.binding).toEqual(TARGET.agentBinding);
      expect(h.runExternal).toHaveBeenCalledWith(
        expect.objectContaining({ binding: TARGET.agentBinding, envelope }),
      );
      expect(h.runInternal).not.toHaveBeenCalled();
    },
  );

  it('accepts Ink for a persisted Operate target without changing its mode', async () => {
    const target: FixedAgentNodeTarget = {
      ...TARGET,
      agentBinding: { kind: 'internal' },
      agentMode: 'operate',
    };
    const h = createHarness({ target });
    const envelope: ChatEnvelope = {
      ...ENVELOPE,
      user: { ...ENVELOPE.user, inputKind: 'ink-intent' },
    };
    const invocation = await h.service.invoke({
      ...invocationOptions(),
      requestBinding: { kind: 'internal' },
      envelope,
      submission: createChatSubmission(envelope, [
        { type: 'text', text: 'Prepared Ink request' },
      ]),
    });
    for await (const _event of invocation.events) {
      // Drain the canonical invocation stream.
    }
    expect(h.runInternal).toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'operate' }),
    );
  });

  it('keeps slow input preparation inside cancellable admission and never dispatches after stop', async () => {
    const h = createHarness();
    let finishPreparation!: () => void;
    let started!: () => void;
    const preparing = new Promise<void>((resolve) => {
      started = resolve;
    });
    const preparation = new Promise<void>((resolve) => {
      finishPreparation = resolve;
    });
    const pending = h.service.invoke({
      ...invocationOptions(),
      envelope: async () => {
        started();
        await preparation;
        return ENVELOPE;
      },
    });
    await preparing;
    expect(h.startLifecycle).toHaveBeenCalledOnce();
    expect(h.service.stop('thread-a')).toBe(true);
    expect(h.release).not.toHaveBeenCalled();
    finishPreparation();
    const invocation = await pending;
    for await (const _event of invocation.events) {
      /* Drain cancelled preparation. */
    }
    expect(h.realizeExternal).not.toHaveBeenCalled();
    expect(h.runExternal).not.toHaveBeenCalled();
    expect(h.finishLifecycle).toHaveBeenCalledOnce();
    expect(h.release).toHaveBeenCalledOnce();
  });

  it('projects input preparation failures with the admitted token and does not realize an execution', async () => {
    const h = createHarness();
    await expect(
      h.service.invoke({
        ...invocationOptions(),
        envelope: async () => {
          throw new Error('Input preparation failed');
        },
      }),
    ).rejects.toThrow('Input preparation failed');
    expect(h.failLifecycle).toHaveBeenCalledWith(
      TARGET,
      'Input preparation failed',
      h.startLifecycle.mock.calls[0]?.[2],
    );
    expect(h.realizeExternal).not.toHaveBeenCalled();
    expect(h.release).toHaveBeenCalledOnce();
  });

  it('admits and installs cancellation before slow external preparation', async () => {
    const h = createHarness();
    let finishPreparation!: () => void;
    const preparation = new Promise<void>((resolve) => {
      finishPreparation = resolve;
    });
    let preparationStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      preparationStarted = resolve;
    });
    h.realizeExternal.mockImplementationOnce(async () => {
      preparationStarted();
      await preparation;
      return {
        binding: TARGET.agentBinding as Extract<
          AgentBinding,
          { kind: 'external' }
        >,
        fixedTarget: TARGET,
        spec: {} as AcpWorkloadSpec,
        handle: {} as AcpHandle,
      };
    });
    const pending = h.service.invoke(invocationOptions());
    await started;
    expect(h.startLifecycle).toHaveBeenCalledOnce();
    expect(h.service.isActive('thread-a', 'canvas-a')).toBe(true);
    expect(h.service.stop('thread-a')).toBe(true);
    expect(h.release).not.toHaveBeenCalled();
    finishPreparation();
    const invocation = await pending;
    for await (const _event of invocation.events) {
      /* Drain settlement. */
    }
    expect(h.runExternal).not.toHaveBeenCalled();
    expect(h.finishLifecycle).toHaveBeenCalledOnce();
    expect(h.release).toHaveBeenCalledOnce();
    expect(h.service.isActive('thread-a', 'canvas-a')).toBe(false);
  });

  it('settles preparation errors and retains the admitted token', async () => {
    const h = createHarness();
    h.realizeExternal.mockRejectedValueOnce(new Error('Profile unavailable'));
    await expect(h.service.invoke(invocationOptions())).rejects.toThrow(
      'Profile unavailable',
    );
    const token = h.startLifecycle.mock.calls[0]?.[2];
    expect(h.failLifecycle).toHaveBeenCalledWith(
      TARGET,
      'Profile unavailable',
      token,
    );
    expect(h.release).toHaveBeenCalledOnce();
    expect(h.runExternal).not.toHaveBeenCalled();
  });

  it('treats cancellation unwinding preparation as cancellation, not an HTTP preparation error', async () => {
    const h = createHarness();
    h.realizeExternal.mockImplementationOnce(async () => {
      h.service.stop('thread-a');
      throw new DOMException('Stopped during preparation', 'AbortError');
    });
    const invocation = await h.service.invoke(invocationOptions());
    expect(invocation.signal.aborted).toBe(true);
    for await (const _event of invocation.events) {
      /* Drain cancelled preparation. */
    }
    expect(h.finishLifecycle).toHaveBeenCalledOnce();
    expect(h.failLifecycle).not.toHaveBeenCalled();
    expect(h.runExternal).not.toHaveBeenCalled();
    expect(h.release).toHaveBeenCalledOnce();
  });

  it('rejects stale requested selection without a lifecycle transition or realization', async () => {
    const h = createHarness();
    await expect(
      h.service.invoke({
        ...invocationOptions(),
        requestBinding: {
          kind: 'external',
          profileId: 'stale',
          alias: 'Old selection',
        },
      }),
    ).rejects.toMatchObject({ code: 'agent_binding_conflict' });
    expect(h.startLifecycle).not.toHaveBeenCalled();
    expect(h.realizeExternal).not.toHaveBeenCalled();
    expect(h.release).toHaveBeenCalledOnce();
  });

  it('rejects an internal node whose confirmed execution uses an external binding without a request binding', async () => {
    const h = createHarness({
      target: null,
      agentTarget: { ...SELECTABLE_TARGET, agentBinding: { kind: 'internal' } },
      canonicalBinding: {
        kind: 'external',
        profileId: 'other',
        alias: 'Other',
      },
    });
    await expect(
      h.service.invoke({
        ...invocationOptions(),
        requestBinding: undefined,
      }),
    ).rejects.toMatchObject({ code: 'agent_binding_conflict' });
    expect(h.realizeExternal).not.toHaveBeenCalled();
    expect(h.runInternal).not.toHaveBeenCalled();
    expect(h.failLifecycle).toHaveBeenCalledOnce();
    expect(h.release).toHaveBeenCalledOnce();
  });

  it('does not turn a captured preparation failure into success when cancellation arrives before the catch', async () => {
    const h = createHarness();
    h.realizeExternal.mockImplementationOnce(async () => {
      const failure = new Error('Canonical record invalid');
      queueMicrotask(() => h.service.stop('thread-a'));
      throw failure;
    });
    await expect(h.service.invoke(invocationOptions())).rejects.toThrow(
      'Canonical record invalid',
    );
    expect(h.failLifecycle).toHaveBeenCalledWith(
      TARGET,
      'Canonical record invalid',
      expect.any(String),
    );
    expect(h.finishLifecycle).not.toHaveBeenCalled();
    expect(h.release).toHaveBeenCalledOnce();
  });

  it('cannot run a lazy stream after explicit disposal released admission', async () => {
    const h = createHarness();
    const invocation = await h.service.invoke(invocationOptions());
    await invocation.dispose(new Error('Transport setup failed'));
    for await (const _event of invocation.events) {
      /* Drain disposed stream. */
    }
    expect(h.runExternal).not.toHaveBeenCalled();
    expect(h.release).toHaveBeenCalledOnce();
  });

  it.each([
    { name: 'empty output', stream: [] as AgentStreamEvent[], outcome: 'done' },
    {
      name: 'Done after an error',
      stream: [
        { type: 'error', data: { error: 'Recoverable' } },
        { type: 'done', data: { message: '' } },
      ] as AgentStreamEvent[],
      outcome: 'done',
    },
    {
      name: 'error after Done',
      stream: [
        { type: 'done', data: { message: '' } },
        { type: 'error', data: { error: 'Late error' } },
      ] as AgentStreamEvent[],
      outcome: 'done',
    },
    {
      name: 'a handled tool error',
      stream: [
        {
          type: 'tool_call',
          data: { toolCallId: 'tool', title: 'read', status: 'failed' },
        },
      ] as AgentStreamEvent[],
      outcome: 'done',
    },
    {
      name: 'an unhandled stream error',
      stream: [
        { type: 'error', data: { error: 'Failed' } },
      ] as AgentStreamEvent[],
      outcome: 'error',
    },
  ])('preserves terminal precedence for $name', async ({ stream, outcome }) => {
    const h = createHarness({ externalEvents: stream });
    const invocation = await h.service.invoke(invocationOptions());
    for await (const _event of invocation.events) {
      /* Drain characterized events. */
    }
    expect(h.finishLifecycle).toHaveBeenCalledTimes(outcome === 'done' ? 1 : 0);
    expect(h.failLifecycle).toHaveBeenCalledTimes(outcome === 'error' ? 1 : 0);
    expect(h.release).toHaveBeenCalledOnce();
  });

  it.each(['done', 'error'] as const)(
    'a late stop cannot rewrite an established %s fact',
    async (outcome) => {
      const h = createHarness({
        externalEvents:
          outcome === 'done'
            ? [{ type: 'done', data: { message: '' } }]
            : [{ type: 'error', data: { error: 'Failure' } }],
      });
      const controller = new AbortController();
      const invocation = await h.service.invoke({
        ...invocationOptions(),
        signal: controller.signal,
      });
      const stream = invocation.events;
      await stream.next();
      expect(h.service.stop('thread-a')).toBe(false);
      controller.abort();
      await stream.next();
      expect(h.failLifecycle).toHaveBeenCalledTimes(
        outcome === 'error' ? 1 : 0,
      );
      expect(h.finishLifecycle).toHaveBeenCalledTimes(
        outcome === 'done' ? 1 : 0,
      );
    },
  );

  it('preserves cancellation when the adapter reports an error after stop', async () => {
    const h = createHarness({
      externalEvents: [
        { type: 'text_delta', data: { content: 'Partial' } },
        { type: 'error', data: { error: 'Aborted' } },
      ],
    });
    const invocation = await h.service.invoke(invocationOptions());
    await invocation.events.next();
    expect(h.service.stop('thread-a')).toBe(true);
    expect(h.release).not.toHaveBeenCalled();
    await invocation.events.next();
    await invocation.events.next();
    expect(h.finishLifecycle).toHaveBeenCalledOnce();
    expect(h.failLifecycle).not.toHaveBeenCalled();
    expect(h.release).toHaveBeenCalledOnce();
  });

  it.each(['done', 'error'] as const)(
    'stream disposal retains an established %s outcome',
    async (outcome) => {
      const h = createHarness({
        externalEvents:
          outcome === 'done'
            ? [{ type: 'done', data: { message: '' } }]
            : [{ type: 'error', data: { error: 'Original failure' } }],
      });
      const invocation = await h.service.invoke(invocationOptions());
      await invocation.events.next();
      await invocation.dispose(new Error('Late transport failure'));
      await invocation.events.return();
      expect(h.finishLifecycle).toHaveBeenCalledTimes(
        outcome === 'done' ? 1 : 0,
      );
      expect(h.failLifecycle).toHaveBeenCalledTimes(
        outcome === 'error' ? 1 : 0,
      );
      if (outcome === 'error') {
        expect(h.failLifecycle).toHaveBeenCalledWith(
          TARGET,
          'Original failure',
          expect.any(String),
        );
      }
      expect(h.release).toHaveBeenCalledOnce();
    },
  );

  it('validates an external binding from a durable workload spec', () => {
    expect(
      externalBindingFromWorkloadSpec({
        binding: { profileId: 'profile-a', alias: 'Researcher' },
      }),
    ).toEqual({
      kind: 'external',
      profileId: 'profile-a',
      alias: 'Researcher',
    });

    expect(externalBindingFromWorkloadSpec({ binding: {} })).toBeNull();
  });

  it('uses the same persisted binding resolution before preparation and invocation', async () => {
    const persistedBinding = {
      kind: 'external' as const,
      profileId: 'profile-persisted',
      alias: 'Persisted Agent',
    };
    const harness = createHarness({
      target: null,
      persistedBinding,
    });

    expect(
      await harness.service.resolveBinding({
        canvasId: 'canvas-a',
        threadId: 'thread-a',
        requestBinding: { kind: 'internal' },
        fixedTarget: null,
      }),
    ).toEqual(persistedBinding);
  });

  it('reads built-in Space Prompt snapshots without inferring from ACP preambles', () => {
    expect(
      spacePromptFromWorkloadSpec({
        hostContext: {
          spacePrompt: '<space_prompt>Internal</space_prompt>',
        },
      }),
    ).toBe('<space_prompt>Internal</space_prompt>');
    expect(
      spacePromptFromWorkloadSpec({
        initialPreamble: [
          'Bootstrap',
          '<space_prompt>External</space_prompt>',
          'Node constraints',
        ],
      }),
    ).toBeUndefined();
    expect(
      spacePromptFromWorkloadSpec({ initialPreamble: ['Bootstrap'] }),
    ).toBeUndefined();
  });

  it('resolves a persisted external Thread without a fixed Agent Node', async () => {
    const binding = {
      kind: 'external' as const,
      profileId: 'profile-selectable',
      alias: 'Selectable Agent',
    };
    const harness = createHarness({ target: null, persistedBinding: binding });

    await expect(
      harness.service.resolveExternalTarget('canvas-a', 'thread-a'),
    ).resolves.toEqual({ binding, fixedTarget: null });
  });

  it('prefers the fixed Agent Node binding when one exists', async () => {
    const harness = createHarness({
      persistedBinding: {
        kind: 'external',
        profileId: 'profile-record',
        alias: 'Recorded Agent',
      },
    });

    await expect(
      harness.service.resolveExternalTarget('canvas-a', 'thread-a'),
    ).resolves.toEqual({ binding: TARGET.agentBinding, fixedTarget: TARGET });
  });

  it('uses persisted fixed binding and overrides under one leased lifecycle', async () => {
    const acceptance = { threadId: 'thread-a', turnStartSeq: 3 };
    const harness = createHarness({ acceptance });
    const invocation = await harness.service.invoke(invocationOptions());

    expect(harness.startLifecycle).toHaveBeenCalledWith(
      TARGET,
      'Investigate this',
      expect.any(String),
    );
    expect(harness.runExternal).not.toHaveBeenCalled();

    const emitted: AgentStreamEvent[] = [];
    for await (const event of invocation.events) emitted.push(event);

    expect(invocation.binding).toEqual(TARGET.agentBinding);
    expect(emitted.map((event) => event.type)).toEqual(['text_delta', 'done']);
    expect(harness.runExternal).toHaveBeenCalledWith(
      expect.objectContaining({
        handle: expect.any(Object),
        binding: TARGET.agentBinding,
      }),
    );
    expect(harness.finishLifecycle).toHaveBeenCalledWith(
      TARGET,
      expect.any(String),
    );
    expect(harness.failLifecycle).not.toHaveBeenCalled();
    expect(harness.release).toHaveBeenCalledOnce();
  });

  it('carries standalone Chat directory intent into canonical external realization', async () => {
    const harness = createHarness({ target: null, agentTarget: null });
    const invocation = await harness.service.invoke({
      ...invocationOptions(),
      requestedCwd: '/chat/project',
    });
    for await (const _event of invocation.events) {
      /* Drain the invocation. */
    }
    expect(harness.realizeExternal).toHaveBeenCalledWith(
      expect.objectContaining({
        requestedCwd: '/chat/project',
        agentTarget: null,
        fixedTarget: null,
      }),
    );
  });

  it('passes a structured submission to the external Agent handle', async () => {
    const harness = createHarness();
    const submission = createInteractiveViewSubmission({
      protocolVersion: 1,
      nodeId: 'node-view',
      actionId: 'approve-plan',
      input: { approved: true },
      viewRevision: 'view-rev',
    });
    const invocation = await harness.service.invokeSubmission({
      ...invocationOptions(),
      submission,
    });

    for await (const _event of invocation.events) {
      // Drain the canonical invocation stream.
    }

    expect(harness.runExternal).toHaveBeenCalledWith(
      expect.objectContaining({ submission }),
    );
  });

  it('writes an error terminal for a failed fixed-node stream', async () => {
    const harness = createHarness({
      externalEvents: [{ type: 'error', data: { error: 'Agent unavailable' } }],
    });
    const invocation = await harness.service.invoke(invocationOptions());

    for await (const _event of invocation.events) {
      // Drain the canonical invocation stream.
    }

    expect(harness.failLifecycle).toHaveBeenCalledWith(
      TARGET,
      'Agent unavailable',
      expect.any(String),
    );
    expect(harness.finishLifecycle).not.toHaveBeenCalled();
    expect(harness.release).toHaveBeenCalledOnce();
  });

  it.each([
    { effort: undefined, realised: false, expectedEffort: 'high' },
    { effort: null, realised: false, expectedEffort: undefined },
    { effort: 'low' as const, realised: false, expectedEffort: 'low' },
    { effort: 'off' as const, realised: false, expectedEffort: 'off' },
    { effort: undefined, realised: true, expectedEffort: undefined },
  ])(
    'respects launch effort inheritance and explicit resets: %j',
    async ({ effort, realised, expectedEffort }) => {
      const target: FixedAgentNodeTarget = {
        ...TARGET,
        agentBinding: { kind: 'internal' },
        launchOverrides: { model: 'launch-model', thoughtLevel: 'high' },
      };
      const harness = createHarness({
        target,
        persistedSpacePrompt: { realised },
      });
      const invocation = await harness.service.invoke({
        ...invocationOptions(),
        fixedTarget: target,
        requestBinding: { kind: 'internal' },
        modelId: effort === null ? 'incompatible-model' : undefined,
        reasoningEffort: effort,
      });

      for await (const _event of invocation.events) {
        // Drain the canonical invocation stream.
      }

      expect(harness.runInternal).toHaveBeenCalledWith(
        expect.objectContaining({
          modelId:
            effort === null
              ? 'incompatible-model'
              : realised
                ? undefined
                : 'launch-model',
          reasoningEffort: expectedEffort,
        }),
      );
    },
  );

  it('applies persisted initial instructions to a Huabu Agent', async () => {
    const target: FixedAgentNodeTarget = {
      ...TARGET,
      agentBinding: { kind: 'internal' },
      launchOverrides: {
        additionalInitialPreamble: 'Review before making changes.',
      },
    };
    const harness = createHarness({ target });
    const invocation = await harness.service.invoke({
      ...invocationOptions(),
      fixedTarget: target,
      requestBinding: { kind: 'internal' },
    });

    for await (const _event of invocation.events) {
      // Drain the canonical invocation stream.
    }

    expect(harness.runInternal).toHaveBeenCalledWith(
      expect.objectContaining({
        context: expect.objectContaining({
          systemPrompt: expect.stringContaining(
            'Review before making changes.',
          ),
        }),
        spacePrompt: 'Space prompt',
      }),
    );
  });

  it('uses the persisted Question mode instead of a request-side elevation', async () => {
    const target: FixedAgentNodeTarget = {
      ...TARGET,
      agentBinding: { kind: 'internal' },
      agentMode: 'ask',
    };
    const harness = createHarness({ target });
    const invocation = await harness.service.invoke({
      ...invocationOptions(),
      mode: 'operate',
      requestBinding: { kind: 'internal' },
      fixedTarget: target,
    });

    for await (const _event of invocation.events) {
      // Drain the canonical invocation stream.
    }

    expect(harness.runInternal).toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'ask' }),
    );
  });

  it('realizes and dispatches Ink through an external target', async () => {
    const acceptance = { threadId: 'thread-a', turnStartSeq: 3 };
    const harness = createHarness({ acceptance });
    const envelope: ChatEnvelope = {
      ...ENVELOPE,
      user: { ...ENVELOPE.user, inputKind: 'ink-intent' },
    };

    const invocation = await harness.service.invoke({
      ...invocationOptions(),
      envelope,
      submission: createChatSubmission(envelope, [
        { type: 'text', text: 'Prepared Ink request' },
      ]),
    });
    for await (const _event of invocation.events) {
      // Drain the external invocation.
    }

    expect(harness.realizeExternal).toHaveBeenCalledOnce();
    expect(harness.runExternal).toHaveBeenCalledWith(
      expect.objectContaining({ envelope }),
    );
    expect(harness.startLifecycle).toHaveBeenCalledOnce();
    await expect(invocation.acceptance).resolves.toEqual(acceptance);
    expect(harness.finishLifecycle).toHaveBeenCalledWith(
      TARGET,
      expect.any(String),
      { consumePendingInkIntentLabel: true },
    );
  });

  it('preserves the durable acceptance identity outside the Agent event log', async () => {
    const acceptance = { threadId: 'thread-a', turnStartSeq: 3 };
    const target: FixedAgentNodeTarget = {
      ...TARGET,
      agentBinding: { kind: 'internal' },
    };
    const harness = createHarness({ target, acceptance });
    const invocation = await harness.service.invoke({
      ...invocationOptions(),
      requestBinding: { kind: 'internal' },
      fixedTarget: target,
    });

    for await (const _event of invocation.events) {
      // Drain the canonical invocation stream.
    }

    await expect(invocation.acceptance).resolves.toEqual(acceptance);
  });

  it('collects a Space Prompt for a selectable built-in Agent Node', async () => {
    const harness = createHarness({
      agentTarget: SELECTABLE_TARGET,
      target: null,
    });
    const invocation = await harness.service.invoke({
      ...invocationOptions(),
      requestBinding: { kind: 'internal' },
      agentTarget: SELECTABLE_TARGET,
      fixedTarget: null,
    });

    for await (const _event of invocation.events) {
      // Drain the canonical invocation stream.
    }

    expect(harness.collectSpacePrompt).toHaveBeenCalledWith(
      'canvas-a',
      SELECTABLE_TARGET.nodeId,
    );
    expect(harness.runInternal).toHaveBeenCalledWith(
      expect.objectContaining({ spacePrompt: 'Space prompt' }),
    );
    expect(harness.startLifecycle).toHaveBeenCalledWith(
      SELECTABLE_TARGET,
      'Investigate this',
      expect.any(String),
    );
  });

  it('passes a selectable Agent Node to external realization', async () => {
    const harness = createHarness({
      agentTarget: SELECTABLE_TARGET,
      target: null,
    });
    const invocation = await harness.service.invoke({
      ...invocationOptions(),
      agentTarget: SELECTABLE_TARGET,
      fixedTarget: null,
    });

    for await (const _event of invocation.events) {
      // Drain the canonical invocation stream.
    }

    expect(harness.realizeExternal).toHaveBeenCalledWith(
      expect.objectContaining({
        agentTarget: SELECTABLE_TARGET,
        fixedTarget: null,
      }),
    );
    expect(harness.startLifecycle).toHaveBeenCalledWith(
      SELECTABLE_TARGET,
      'Investigate this',
      expect.any(String),
    );
  });

  it('does not collect a Space Prompt for a node-less thread', async () => {
    const harness = createHarness({ agentTarget: null, target: null });
    const invocation = await harness.service.invoke({
      ...invocationOptions(),
      requestBinding: { kind: 'internal' },
      agentTarget: null,
      fixedTarget: null,
    });

    for await (const _event of invocation.events) {
      // Drain the canonical invocation stream.
    }

    expect(harness.collectSpacePrompt).not.toHaveBeenCalled();
  });

  it('does not dispatch when the start lifecycle patch fails', async () => {
    const harness = createHarness({
      startError: new Error('Canvas update failed'),
    });

    await expect(harness.service.invoke(invocationOptions())).rejects.toThrow(
      'Canvas update failed',
    );
    expect(harness.runExternal).not.toHaveBeenCalled();
    expect(harness.release).toHaveBeenCalledOnce();
  });

  it('reports a busy thread without starting lifecycle or dispatch', async () => {
    const harness = createHarness({ busy: true });

    await expect(
      harness.service.invoke(invocationOptions()),
    ).rejects.toBeInstanceOf(AgentThreadBusyError);
    expect(harness.startLifecycle).not.toHaveBeenCalled();
    expect(harness.runExternal).not.toHaveBeenCalled();
  });

  it('surfaces terminal lifecycle failures and still releases the lease', async () => {
    const harness = createHarness({
      finishError: new Error('Terminal Canvas update failed'),
    });
    const invocation = await harness.service.invoke(invocationOptions());

    await expect(async () => {
      for await (const _event of invocation.events) {
        // Drain the canonical invocation stream.
      }
    }).rejects.toThrow('Terminal Canvas update failed');
    expect(harness.release).toHaveBeenCalledOnce();
  });

  it('can dispose an invocation before its lazy stream starts', async () => {
    const harness = createHarness();
    const invocation = await harness.service.invoke(invocationOptions());

    await invocation.dispose(new Error('SSE setup failed'));

    expect(harness.runExternal).not.toHaveBeenCalled();
    expect(harness.failLifecycle).toHaveBeenCalledWith(
      TARGET,
      'SSE setup failed',
      expect.any(String),
    );
    expect(harness.release).toHaveBeenCalledOnce();
  });

  it('exposes explicit stop for any invocation path', async () => {
    const harness = createHarness();
    const invocation = await harness.service.invoke(invocationOptions());

    expect(harness.service.stop('thread-a')).toBe(true);
    expect(invocation.signal.aborted).toBe(true);
    expect(harness.service.stop('thread-a')).toBe(false);
    await invocation.dispose();
  });

  it('reports durable acceptance while stopping an active invocation', async () => {
    const acceptance = { threadId: 'thread-a', turnStartSeq: 4 };
    let releaseRun!: () => void;
    const internalGate = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });
    const harness = createHarness({
      acceptance,
      agentTarget: SELECTABLE_TARGET,
      target: null,
      internalGate,
    });
    const invocation = await harness.service.invoke({
      ...invocationOptions(),
      fixedTarget: null,
      requestBinding: { kind: 'internal' },
    });
    const draining = invocation.events.next();
    await invocation.acceptance;

    await expect(harness.service.stopAndWait('thread-a')).resolves.toEqual({
      stopped: true,
      acceptance,
    });
    releaseRun();
    await draining;
  });

  it('preserves durable acceptance when stop races with turn-start reporting', async () => {
    const acceptance = { threadId: 'thread-a', turnStartSeq: 4 };
    let enterTurnStart!: () => void;
    const turnStartPending = new Promise<void>((resolve) => {
      enterTurnStart = resolve;
    });
    let releaseTurnStart!: () => void;
    const turnStartGate = new Promise<void>((resolve) => {
      releaseTurnStart = resolve;
    });
    const harness = createHarness({
      acceptance,
      agentTarget: SELECTABLE_TARGET,
      target: null,
      beforeTurnStarted: async () => {
        enterTurnStart();
        await turnStartGate;
      },
    });
    const invocation = await harness.service.invoke({
      ...invocationOptions(),
      fixedTarget: null,
      requestBinding: { kind: 'internal' },
    });
    const draining = invocation.events.next();
    await turnStartPending;

    let stopSettled = false;
    const stopping = harness.service.stopAndWait('thread-a').finally(() => {
      stopSettled = true;
    });
    await Promise.resolve();
    expect(stopSettled).toBe(false);

    releaseTurnStart();
    await expect(stopping).resolves.toEqual({ stopped: true, acceptance });
    await expect(invocation.acceptance).resolves.toEqual(acceptance);
    await draining;
  });

  it('reports not-started when dispatch settles without durable acceptance', async () => {
    let enterTurnStart!: () => void;
    const turnStartPending = new Promise<void>((resolve) => {
      enterTurnStart = resolve;
    });
    let releaseTurnStart!: () => void;
    const turnStartGate = new Promise<void>((resolve) => {
      releaseTurnStart = resolve;
    });
    const harness = createHarness({
      agentTarget: SELECTABLE_TARGET,
      target: null,
      skipTurnStarted: true,
      beforeTurnStarted: async () => {
        enterTurnStart();
        await turnStartGate;
      },
    });
    const invocation = await harness.service.invoke({
      ...invocationOptions(),
      fixedTarget: null,
      requestBinding: { kind: 'internal' },
    });
    const draining = invocation.events.next();
    await turnStartPending;

    const stopping = harness.service.stopAndWait('thread-a');
    releaseTurnStart();

    await expect(stopping).resolves.toEqual({
      stopped: true,
      acceptance: null,
    });
    await expect(invocation.acceptance).resolves.toBeNull();
    await draining;
  });

  it('does not wait for acceptance when stopped before lazy stream consumption', async () => {
    const harness = createHarness({
      acceptance: { threadId: 'thread-a', turnStartSeq: 4 },
      agentTarget: SELECTABLE_TARGET,
      target: null,
    });
    const invocation = await harness.service.invoke({
      ...invocationOptions(),
      fixedTarget: null,
      requestBinding: { kind: 'internal' },
    });

    await expect(harness.service.stopAndWait('thread-a')).resolves.toEqual({
      stopped: true,
      acceptance: null,
    });
    expect(invocation.signal.aborted).toBe(true);
    await invocation.dispose();
  });

  it('registers before lifecycle start and exposes durable turn readiness', async () => {
    const startLifecycle = vi.fn(async () => {
      expect(service.isActive('thread-a', 'canvas-a')).toBe(true);
    });
    const runExternal = vi.fn((runOptions: { onTurnStarted?: () => void }) => {
      runOptions.onTurnStarted?.();
      return events([{ type: 'done', data: { message: 'Done' } }]);
    });
    const service = new AgentThreadService({
      hasAcceptedRequest: vi.fn(async () => false),
      resolveAgentNode: async () => TARGET,
      resolveFixedAgentNode: async () => TARGET,
      resolvePersistedExternalBinding: () => null,
      resolvePersistedSpacePrompt: () => ({ realised: false }),
      collectSpacePrompt: vi.fn().mockResolvedValue(undefined),
      realizeExternal: vi.fn().mockResolvedValue({
        binding: TARGET.agentBinding,
        fixedTarget: TARGET,
        spec: {} as AcpWorkloadSpec,
        handle: {} as AcpHandle,
      }),
      waitForTurnRelease: vi.fn().mockResolvedValue(undefined),
      acquireTurn: vi.fn(() => vi.fn()),
      startLifecycle,
      finishLifecycle: vi.fn().mockResolvedValue(undefined),
      failLifecycle: vi.fn().mockResolvedValue(undefined),
      approvalLifecycle: vi.fn().mockResolvedValue(undefined),
      hasPendingPermissions: () => false,
      runExternal,
      runInternal: vi.fn(),
      closeHandle: vi.fn(),
    });

    const invocation = await service.invoke(invocationOptions());
    expect(service.isActive('thread-a', 'canvas-b')).toBe(false);
    let readinessSettled = false;
    void service.waitForTurnStart('thread-a', 'canvas-a').then(() => {
      readinessSettled = true;
    });
    await Promise.resolve();
    expect(readinessSettled).toBe(false);

    const iterator = invocation.events[Symbol.asyncIterator]();
    await iterator.next();

    await expect(
      service.waitForTurnStart('thread-a', 'canvas-a'),
    ).resolves.toBe(true);
    await iterator.next();
    expect(service.isActive('thread-a', 'canvas-a')).toBe(false);
  });

  it('settles readiness as false when disposed before dispatch starts', async () => {
    const harness = createHarness();
    const invocation = await harness.service.invoke(invocationOptions());
    const readiness = harness.service.waitForTurnStart('thread-a', 'canvas-a');

    await invocation.dispose(new Error('SSE setup failed'));

    await expect(readiness).resolves.toBe(false);
    expect(harness.service.isActive('thread-a', 'canvas-a')).toBe(false);
  });
});

it('does not stop an invocation owned by another Canvas', async () => {
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const harness = createHarness({
    target: null,
    agentTarget: null,
    internalGate: gate,
  });
  const invocation = await harness.service.invoke({
    ...invocationOptions(),
    requestBinding: { kind: 'internal' },
    fixedTarget: null,
    agentTarget: null,
  });
  const draining = (async () => {
    for await (const _event of invocation.events) {
      // Keep the invocation active until the gate is released.
    }
  })();

  await expect(
    harness.service.stopAndWait('thread-a', 'canvas-b'),
  ).resolves.toEqual({ stopped: false, acceptance: null });
  expect(invocation.signal.aborted).toBe(false);

  releaseGate();
  await draining;
});

it('refuses an unqualified stop when an active and a pending same-ID conversation differ in Space', async () => {
  const h = createHarness({ target: null, agentTarget: null });
  const invocation = await h.service.invoke({
    ...invocationOptions(),
    requestBinding: { kind: 'internal' },
    fixedTarget: null,
    agentTarget: null,
  });
  const pending = h.service.beginPreparation(
    'thread-a',
    'canvas-b',
    'request-a',
  );
  try {
    expect(
      await h.service.stopAndWait('thread-a', undefined, 'request-a'),
    ).toMatchObject({ stopped: false, acceptance: null });
    expect(invocation.signal.aborted).toBe(false);
    expect(pending.signal.aborted).toBe(false);
    expect(h.service.stop('thread-a')).toBe(false);
    expect(
      await h.service.stopAndWait('thread-a', 'canvas-b', 'request-a'),
    ).toMatchObject({ stopped: true });
    expect(pending.signal.aborted).toBe(true);
    expect(invocation.signal.aborted).toBe(false);
  } finally {
    pending.finish();
    await invocation.dispose();
  }
});

it.each(['Space', 'Workspace'])(
  'admits and controls same-ID invocations independently across %s boundaries',
  async (boundary) => {
    const h = createHarness({
      target: null,
      agentTarget: null,
      realTurnLease: true,
    });
    const inWorkspace = <T>(id: string, operation: () => T): T =>
      runInWorkspace(
        { handle: { workspaceId: id, name: id }, path: null },
        operation,
      );
    const aOwner = 'workspace-a';
    const bOwner = boundary === 'Space' ? aOwner : 'workspace-b';
    const bCanvas = boundary === 'Space' ? 'canvas-b' : 'canvas-a';
    const options = {
      ...invocationOptions(),
      requestId: 'request-a',
      requestBinding: { kind: 'internal' as const },
      fixedTarget: null,
      agentTarget: null,
    };
    const first = await inWorkspace(aOwner, () => h.service.invoke(options));
    let second: Awaited<ReturnType<typeof h.service.invoke>> | undefined;
    try {
      second = await inWorkspace(bOwner, () =>
        h.service.invoke({ ...options, canvasId: bCanvas }),
      );
      expect(first.signal.aborted).toBe(false);
      expect(second.signal.aborted).toBe(false);
      await expect(
        inWorkspace(aOwner, () => h.service.invoke(options)),
      ).rejects.toBeInstanceOf(AgentThreadBusyError);
      if (boundary === 'Space') {
        expect(
          await inWorkspace(aOwner, () => h.service.stopAndWait('thread-a')),
        ).toEqual({ stopped: false, acceptance: null });
        expect(first.signal.aborted).toBe(false);
        expect(second.signal.aborted).toBe(false);
      }
      expect(
        await inWorkspace(aOwner, () =>
          h.service.stopAndWait('thread-a', 'canvas-a', 'request-a'),
        ),
      ).toMatchObject({ stopped: true });
      expect(first.signal.aborted).toBe(true);
      expect(second.signal.aborted).toBe(false);
      const pending = inWorkspace(bOwner, () =>
        h.service.beginPreparation('thread-a', bCanvas, 'request-a'),
      );
      expect(pending.signal.aborted).toBe(false);
      pending.finish();
      expect(
        inWorkspace(bOwner, () => h.service.isActive('thread-a', bCanvas)),
      ).toBe(true);
    } finally {
      await inWorkspace(aOwner, () => first.dispose());
      const bInvocation = second;
      if (bInvocation) await inWorkspace(bOwner, () => bInvocation.dispose());
    }
  },
);

it('includes unnamed running turns in Stop scopes without treating them as Space cards', async () => {
  let release = () => {};
  const internalGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const h = createHarness({ target: null, agentTarget: null, internalGate });
  const invocation = await h.service.invoke({
    ...invocationOptions(),
    canvasId: undefined,
    requestBinding: { kind: 'internal' },
    fixedTarget: null,
    agentTarget: null,
  });
  const draining = invocation.events.next();
  await invocation.acceptance;
  const pending = h.service.beginPreparation('thread-a', 'canvas-a');
  try {
    expect(h.service.activeCanvasScopes('thread-a')).toEqual(
      new Set([undefined, 'canvas-a']),
    );
    expect(h.service.activeCanvasIds()).toEqual(new Set(['canvas-a']));
    expect(h.service.activeCanvasScopes('other-thread')).toEqual(new Set());
    await expect(h.service.stopAndWait('thread-a')).resolves.toMatchObject({
      stopped: false,
    });
    expect(invocation.signal.aborted).toBe(false);
    expect(pending.signal.aborted).toBe(false);
    pending.finish();
    await expect(h.service.stopAndWait('thread-a')).resolves.toMatchObject({
      stopped: true,
    });
    expect(invocation.signal.aborted).toBe(true);
  } finally {
    pending.finish();
    release();
    await draining;
    await invocation.dispose();
  }
});

it('uses the same ownerless admission identity as unnamed local realization', async () => {
  const h = createHarness({
    target: null,
    agentTarget: null,
    realTurnLease: true,
  });
  const release = acquireAgentTurn('thread-a', { name: '' });
  expect(release).not.toBeNull();
  try {
    await expect(
      runInWorkspace(
        {
          handle: { workspaceId: 'local-workspace', name: 'Local' },
          path: null,
        },
        () =>
          h.service.invoke({
            ...invocationOptions(),
            canvasId: undefined,
            requestBinding: { kind: 'internal' },
            fixedTarget: null,
            agentTarget: null,
          }),
      ),
    ).rejects.toBeInstanceOf(AgentThreadBusyError);
  } finally {
    release?.();
  }
});

it('keeps stop tracking and readiness inside the invocation Workspace', async () => {
  const harness = createHarness({ target: null, agentTarget: null });
  const inWorkspace = <T>(id: string, operation: () => T): T =>
    runInWorkspace(
      { handle: { workspaceId: id, name: id }, path: null },
      operation,
    );
  const invocation = await inWorkspace('workspace-a', () =>
    harness.service.invoke({
      ...invocationOptions(),
      requestBinding: { kind: 'internal' },
      fixedTarget: null,
      agentTarget: null,
    }),
  );
  const preparation = inWorkspace('workspace-a', () =>
    harness.service.beginPreparation('thread-a', 'canvas-a', 'request-a'),
  );
  try {
    await inWorkspace('workspace-b', async () => {
      expect(harness.service.isActive('thread-a', 'canvas-a')).toBe(false);
      expect(
        await harness.service.waitForTurnStart('thread-a', 'canvas-a'),
      ).toBe(false);
      expect(harness.service.stop('thread-a')).toBe(false);
      expect(
        await harness.service.stopAndWait('thread-a', 'canvas-a', 'request-a'),
      ).toMatchObject({ stopped: false, acceptance: null });
    });
    expect(invocation.signal.aborted).toBe(false);
    expect(preparation.signal.aborted).toBe(false);
    const delayed = inWorkspace('workspace-a', () =>
      harness.service.beginPreparation('thread-a', 'canvas-a', 'request-a'),
    );
    expect(delayed.signal.aborted).toBe(false);
    delayed.finish();
    await inWorkspace('workspace-a', async () => {
      expect(harness.service.isActive('thread-a', 'canvas-a')).toBe(true);
      expect(
        await harness.service.stopAndWait('thread-a', 'canvas-a'),
      ).toMatchObject({ stopped: true });
    });
    expect(invocation.signal.aborted).toBe(true);
    expect(preparation.signal.aborted).toBe(true);
  } finally {
    preparation.finish();
    await inWorkspace('workspace-a', () => invocation.dispose());
  }
});

it('shares a run with everyone who uses its Space', async () => {
  const harness = createHarness({ target: null, agentTarget: null });
  const as = <T>(principalId: string, operation: () => T): T =>
    openPersonalSettings(() => {
      useCaller({
        principal: { principalId, kind: 'user' },
        member: true,
        owner: false,
        access: {
          can: async () => true,
          claim: async () => {},
          workspaces: async () => 'all',
        },
      });
      return operation();
    });
  const invocation = await as('alice', () =>
    harness.service.invoke({
      ...invocationOptions(),
      requestBinding: { kind: 'internal' },
      fixedTarget: null,
      agentTarget: null,
    }),
  );
  const preparation = as('alice', () =>
    harness.service.beginPreparation('thread-a', 'canvas-a', 'request-a'),
  );
  try {
    await as('bob', async () => {
      // Space moves and deletes refuse while it runs, whoever asks.
      expect(harness.service.isActive('thread-a', 'canvas-a')).toBe(true);
      await harness.service.stopAndWait('thread-a', 'canvas-a', 'request-a');
      expect(
        await harness.service.stopAndWait('thread-a', 'canvas-a'),
      ).toMatchObject({ stopped: true });
    });
    expect(invocation.signal.aborted).toBe(true);
    expect(preparation.signal.aborted).toBe(true);
    // A delayed POST for the stopped request is fenced for its starter too.
    const delayed = as('alice', () =>
      harness.service.beginPreparation('thread-a', 'canvas-a', 'request-a'),
    );
    expect(delayed.signal.aborted).toBe(true);
    delayed.finish();
  } finally {
    preparation.finish();
    await as('alice', () => invocation.dispose());
  }
});

it('stops pending preparation before durable invocation starts', async () => {
  const harness = createHarness({ target: null, agentTarget: null });
  const preparation = harness.service.beginPreparation('thread-a', 'canvas-a');

  await expect(
    harness.service.stopAndWait('thread-a', 'canvas-a'),
  ).resolves.toEqual({ stopped: true, acceptance: null });
  expect(preparation.signal.aborted).toBe(true);
  await expect(
    harness.service.invoke({
      ...invocationOptions(),
      requestBinding: { kind: 'internal' },
      fixedTarget: null,
      agentTarget: null,
      signal: preparation.signal,
    }),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(harness.runInternal).not.toHaveBeenCalled();
  preparation.finish();
});

it('stops pending preparation together with an active turn', async () => {
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const harness = createHarness({
    target: null,
    agentTarget: null,
    internalGate: gate,
  });
  const invocation = await harness.service.invoke({
    ...invocationOptions(),
    requestBinding: { kind: 'internal' },
    fixedTarget: null,
    agentTarget: null,
  });
  const draining = (async () => {
    for await (const _event of invocation.events) {
      // Keep the invocation active until the gate is released.
    }
  })();
  const preparation = harness.service.beginPreparation('thread-a', 'canvas-a');

  await expect(
    harness.service.stopAndWait('thread-a', 'canvas-a'),
  ).resolves.toMatchObject({ stopped: true });
  expect(invocation.signal.aborted).toBe(true);
  expect(preparation.signal.aborted).toBe(true);

  releaseGate();
  await draining;
  preparation.finish();
});

describe('AgentThreadService.ownsThread', () => {
  type Dependencies = ConstructorParameters<typeof AgentThreadService>[0];
  const serviceWith = (
    dependencies: Pick<
      NonNullable<Dependencies>,
      'resolveAgentNode' | 'resolvePersistedExternalBinding'
    >,
  ) => new AgentThreadService(dependencies as Dependencies);

  it('owns the thread of an Agent Node in the Space', async () => {
    const persisted = vi.fn(() => null);
    const service = serviceWith({
      resolveAgentNode: async () => TARGET,
      resolvePersistedExternalBinding: persisted,
    });
    await expect(service.ownsThread('canvas-a', 'thread-a')).resolves.toBe(
      true,
    );
    expect(persisted).not.toHaveBeenCalled();
  });

  it('owns an external thread realised in the Space without a node', async () => {
    const service = serviceWith({
      resolveAgentNode: async () => null,
      resolvePersistedExternalBinding: (canvasId) =>
        canvasId === 'canvas-a'
          ? { kind: 'external', profileId: 'profile-a', alias: 'Agent A' }
          : null,
    });
    await expect(service.ownsThread('canvas-a', 'thread-a')).resolves.toBe(
      true,
    );
    await expect(service.ownsThread('canvas-b', 'thread-a')).resolves.toBe(
      false,
    );
  });

  it('owns nothing in a missing Space or under an ambiguous binding', async () => {
    const service = serviceWith({
      resolveAgentNode: async () => {
        throw new AgentThreadResolutionError('canvas_not_found', 'missing');
      },
      resolvePersistedExternalBinding: () => null,
    });
    await expect(service.ownsThread('canvas-a', 'thread-a')).resolves.toBe(
      false,
    );
  });
});

it('realizes the final external binding under the lease for a member', async () => {
  const { openPersonalSettings, useCaller } =
    await import('../identity/personal-settings.js');
  const h = createHarness({
    target: null,
    agentTarget: { ...SELECTABLE_TARGET, agentBinding: TARGET.agentBinding },
  });
  await openPersonalSettings(async () => {
    useCaller({
      principal: { principalId: 'carol', kind: 'user' },
      member: true,
      owner: false,
      access: {
        can: async () => true,
        claim: async () => {},
        workspaces: async () => [],
      },
    });
    const invocation = await h.service.invoke({
      canvasId: 'canvas-a',
      threadId: 'thread-a',
      content: 'hello',
      envelope: ENVELOPE,
      mode: 'ask',
      logger,
    });
    expect(invocation.binding.kind).toBe('external');
    expect(h.realizeExternal).toHaveBeenCalledOnce();
    await invocation.dispose();
  });
  expect(h.release).toHaveBeenCalled();
});
