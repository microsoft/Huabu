// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { randomUUID } from 'node:crypto';

import { acpSessionRegistry, emptyAcpOverlay } from '@agenetes/acp-driver';
import {
  NOT_STARTED_STOP_REASON,
  STEER_ABORT_REASON,
} from '@agenetes/protocol';
import { threadIdentityKey } from '@agenetes/runtime';

import { isCanvasIntent } from '@huabu/shared';
import { AGENT_SSE_EVENTS, agentBindingSchema } from '@huabu/shared';

import { externalAgentRealization } from './acp/external-agent-realization.js';
import { runAcpAgent } from './acp/service.js';
import { agenetes, EXTERNAL_DRIVER_KIND } from './agenetes/drivers.js';
import { chatEnvelopeFromSubmission } from './agenetes/handle.js';
import { agentNodeBinding } from './agent-node-binding.js';
import { agentNodeLifecycle } from './agent-node-lifecycle.js';
import { prepareAgentSubmission } from './agent-submission.js';
import {
  AgentThreadResolutionError,
  agentThreadResolver,
  type AgentNodeTarget,
  type FixedAgentNodeTarget,
} from './agent-thread-resolver.js';
import { runAgent } from './agent.service.js';
import { envelopeHasImage } from './conversation/envelope.js';
import { conversationTitleService } from './conversation-title.service.js';
import { AgentInboxService } from './inbox.service.js';
import { InkAgentModeError } from './ink-response.js';
import { readWorkspaceMemory } from './memory/index.js';
import { planSkillDispatch } from './skill-model-routing.js';
import { resolveSpacePrompt } from './space-instruction-frames.js';
import {
  AgentThreadBusyError,
  acquireAgentTurn,
  waitForAgentTurnRelease,
} from './turn-lease.js';
import { loadAgent } from '../../prompt/index.js';
import { setSourceTurnProvider } from '../canvas/source-turn.js';
import { getStructuredStore } from '../storage/index.js';
import { canvasAcpNamespace } from '../workspace/paths.js';
import {
  acquireWorkspaceOperationLease,
  getWorkspaceHandle,
} from '../workspace.js';

import type {
  RealizedExternalAgentThread,
  RealizeExternalAgentThreadOptions,
} from './acp/external-agent-realization.js';
import type { HuabuSubmission } from './agenetes/handle.js';
import type { ChatEnvelope } from './conversation/envelope.js';
import type { RenderedSpacePrompt } from './space-instruction-frames.js';
import type { ThreadIdentity } from '@agenetes/runtime';
import type {
  AgentBinding,
  AgentMode,
  AgentStreamEvent,
  AgentTurnAccepted,
  ReasoningEffort,
  StopThreadResponse,
  AgentInitialPreferences,
  InboxReceipt,
  AgentRequest,
  AgentMessageStatus,
  InboxMessage,
} from '@huabu/shared';
import type { FastifyBaseLogger } from 'fastify';

/** What a persisted thread record already settled about a Space prompt. */
interface PersistedSpacePrompt {
  realised: boolean;
  markdown?: string;
  record?: Awaited<ReturnType<typeof agenetes.record>> | null;
}

interface AgentThreadServiceDependencies {
  hasAcceptedRequest: (
    threadId: string,
    canvasId: string | undefined,
    requestId: string,
  ) => Promise<boolean>;
  resolveAgentNode: (
    canvasId: string,
    threadId: string,
  ) => Promise<AgentNodeTarget | null>;
  resolveFixedAgentNode: (
    canvasId: string,
    threadId: string,
  ) => Promise<FixedAgentNodeTarget | null>;
  resolvePersistedExternalBinding: (
    canvasId: string,
    threadId: string,
  ) =>
    | Extract<AgentBinding, { kind: 'external' }>
    | null
    | Promise<Extract<AgentBinding, { kind: 'external' }> | null>;
  resolvePersistedSpacePrompt: (
    canvasId: string,
    threadId: string,
  ) => PersistedSpacePrompt | Promise<PersistedSpacePrompt>;
  collectSpacePrompt: (
    canvasId: string,
    targetAgentNodeId: string,
  ) => Promise<RenderedSpacePrompt | null>;
  realizeExternal: (
    options: RealizeExternalAgentThreadOptions,
  ) => Promise<RealizedExternalAgentThread>;
  waitForTurnRelease: typeof waitForAgentTurnRelease;
  acquireTurn: typeof acquireAgentTurn;
  startLifecycle: typeof agentNodeLifecycle.start;
  finishLifecycle: typeof agentNodeLifecycle.done;
  failLifecycle: typeof agentNodeLifecycle.error;
  approvalLifecycle: typeof agentNodeLifecycle.approval;
  /** Whether the thread has a permission request nobody has answered. */
  hasPendingPermissions: (threadId: string, canvasId: string) => boolean;
  runExternal: typeof runAcpAgent;
  runInternal: typeof runAgent;
  closeHandle: (threadId: string, canvasId?: string) => void | Promise<void>;
  confirmBinding?: typeof agentNodeBinding.confirm;
  resolveConversationTitle?: typeof conversationTitleService.resolvePromptTitle;
}

export function externalBindingFromWorkloadSpec(
  spec: unknown,
): Extract<AgentBinding, { kind: 'external' }> | null {
  if (!spec || typeof spec !== 'object') return null;
  const binding = (spec as { binding?: unknown }).binding;
  if (!binding || typeof binding !== 'object') return null;
  const parsed = agentBindingSchema.safeParse({
    ...(binding as Record<string, unknown>),
    kind: 'external',
  });
  return parsed.success && parsed.data.kind === 'external' ? parsed.data : null;
}

export function spacePromptFromWorkloadSpec(spec: unknown): string | undefined {
  if (!spec || typeof spec !== 'object') return undefined;
  const value = spec as Record<string, unknown>;
  const hostContext = value.hostContext;
  if (hostContext && typeof hostContext === 'object') {
    const prompt = (hostContext as Record<string, unknown>).spacePrompt;
    if (typeof prompt === 'string') return prompt;
  }
  return undefined;
}

const DEFAULT_DEPENDENCIES: AgentThreadServiceDependencies = {
  hasAcceptedRequest: async (threadId, canvasId, requestId) => {
    const hasAcceptedInCanvas = async (id: string): Promise<boolean> => {
      const history = await agenetes.history(canvasAcpNamespace(id), threadId, {
        withTail: true,
      });
      return history.turns.some(
        (turn) =>
          chatEnvelopeFromSubmission(turn.request)?.requestId === requestId,
      );
    };
    if (canvasId !== undefined) return hasAcceptedInCanvas(canvasId);

    const lease = acquireWorkspaceOperationLease();
    try {
      if (await hasAcceptedInCanvas('')) return true;
      const spaces = getStructuredStore().spaces();
      for (const space of await spaces.list()) {
        if (await hasAcceptedInCanvas(space.canvasId)) return true;
      }
      return false;
    } finally {
      lease.release();
    }
  },
  resolveAgentNode: (canvasId, threadId) =>
    agentThreadResolver.resolveAgentNode(canvasId, threadId),
  resolveFixedAgentNode: (canvasId, threadId) =>
    agentThreadResolver.resolveFixedAgentNode(canvasId, threadId),
  resolvePersistedExternalBinding: async (canvasId, threadId) => {
    const record = await agenetes.record(
      canvasAcpNamespace(canvasId),
      threadId,
    );
    if (!record || record.spec.kind !== EXTERNAL_DRIVER_KIND) return null;
    return externalBindingFromWorkloadSpec(record.spec.spec);
  },
  resolvePersistedSpacePrompt: async (canvasId, threadId) => {
    const record = await agenetes.record(
      canvasAcpNamespace(canvasId),
      threadId,
    );
    if (!record) return { realised: false, record: null };
    const markdown = spacePromptFromWorkloadSpec(record.spec.spec);
    return markdown
      ? { realised: true, markdown, record }
      : { realised: true, record };
  },
  collectSpacePrompt: resolveSpacePrompt,
  realizeExternal: (options) => externalAgentRealization.realize(options),
  waitForTurnRelease: waitForAgentTurnRelease,
  acquireTurn: acquireAgentTurn,
  startLifecycle: async (target, content, token) => {
    await agentNodeLifecycle.start(target, content, token);
    // Preparation can fail before a driver exists; naming never requires ACP.
    await conversationTitleService.ensureFallback(
      target.canvasId,
      target.threadId,
      content,
    );
  },
  finishLifecycle: (...args) => agentNodeLifecycle.done(...args),
  failLifecycle: (...args) => agentNodeLifecycle.error(...args),
  approvalLifecycle: (...args) => agentNodeLifecycle.approval(...args),
  hasPendingPermissions: (threadId, canvasId) =>
    acpSessionRegistry.hasPendingPermissions(
      threadId,
      canvasAcpNamespace(canvasId),
    ),
  runExternal: runAcpAgent,
  runInternal: runAgent,
  closeHandle: async (threadId, canvasId) =>
    await agenetes.close(threadId, canvasAcpNamespace(canvasId ?? '')),
  confirmBinding: (...args) => agentNodeBinding.confirm(...args),
  resolveConversationTitle: (canvasId, threadId, content) =>
    conversationTitleService.resolvePromptTitle(canvasId, threadId, content),
};

export { AgentThreadBusyError } from './turn-lease.js';

export class AgentRequestStoppedError extends Error {
  constructor() {
    super('The Agent request was stopped before execution.');
    this.name = 'AgentRequestStoppedError';
  }
}

export interface AgentThreadInvocationOptions {
  requestId?: string;
  threadId: string;
  canvasId?: string;
  content: string;
  mode: AgentMode;
  /** Expensive context gathering runs after admission and cancellation tracking. */
  envelope: ChatEnvelope | (() => Promise<ChatEnvelope>);
  /** Canonical durable submission; ordinary chat callers omit it. */
  submission?: HuabuSubmission;
  requestBinding?: AgentBinding;
  requestedCwd?: string;
  requestedPreferences?: AgentInitialPreferences;
  agentTarget?: AgentNodeTarget | null;
  fixedTarget?: FixedAgentNodeTarget | null;
  modelId?: string;
  reasoningEffort?: ReasoningEffort | null;
  signal?: AbortSignal;
  logger: FastifyBaseLogger;
  debugPrompt?: {
    turnNumber: number;
    threadId: string;
    mode: string;
    logger: FastifyBaseLogger;
  };
}

type EffectiveAgentThreadInvocationOptions = Omit<
  AgentThreadInvocationOptions,
  'signal' | 'envelope' | 'reasoningEffort'
> & {
  signal: AbortSignal;
  reasoningEffort?: ReasoningEffort;
  envelope?: ChatEnvelope;
  spacePrompt?: string;
  externalRealization?: RealizedExternalAgentThread;
  onExecutionCreated?: () => Promise<void>;
};

export interface AgentThreadInvocation {
  inboxReceipt?: InboxReceipt;
  binding: AgentBinding;
  fixedTarget: FixedAgentNodeTarget | null;
  signal: AbortSignal;
  /** Resolves after the canonical turn start is durable, or null if unavailable. */
  acceptance: Promise<AgentTurnAccepted | null>;
  events: AsyncGenerator<AgentStreamEvent, void>;
  dispose: (error?: unknown) => Promise<void>;
}

export interface ExternalAgentThreadTarget {
  binding: Extract<AgentBinding, { kind: 'external' }>;
  fixedTarget: FixedAgentNodeTarget | null;
}

/**
 * A run belongs to its Workspace and Space, not to the person who started it:
 * whoever may use the Space sees it running, and Space moves and deletes
 * refuse while it does. Routes authorize the Space before reaching these.
 */
interface ActiveAgentInvocation {
  identity: ThreadIdentity;
  workspaceId?: string;
  requestId?: string;
  canvasId?: string;
  abortController: AbortController;
  turnStartState: TurnStartState | null;
  turnStarted: Promise<TurnStartState>;
  resolveTurnStarted: (state: TurnStartState) => void;
  phase: 'preparing' | 'dispatching' | 'executing' | 'stopping' | 'settled';
  outcome?: 'done' | 'error';
  /** A durable turn_start can precede external agent placement. */
  awaitingAgentEvent?: boolean;
  errorMessage?: string;
  /** Drop the node's waiting-for-approval mark once nothing is pending. */
  refreshApproval?: () => Promise<void>;
  /**
   * The id the conversation's history gives this run's turn, read once on
   * the run's first Space write; see {@link AgentThreadService.sourceTurn}.
   */
  sourceTurn?: Promise<string | undefined>;
}

interface PendingAgentPreparation {
  identity: ThreadIdentity;
  workspaceId?: string;
  requestId?: string;
  canvasId?: string;
  abortController: AbortController;
}

type TurnStartState =
  | { started: true; acceptance?: AgentTurnAccepted }
  | { started: false };

function buildAgentSystemPrompt(params: {
  canvasId: string | undefined;
  mode: Parameters<typeof loadAgent>[0];
  additionalInitialPreamble?: string;
  spacePrompt?: string;
}): string {
  const agentCfg = loadAgent(params.mode, { canvasId: params.canvasId });
  const workspaceMemory = readWorkspaceMemory();
  const base = workspaceMemory
    ? `${agentCfg.systemPrompt}\n\n<workspace_memory>\n${workspaceMemory}\n</workspace_memory>`
    : agentCfg.systemPrompt;
  return [base, params.spacePrompt, params.additionalInitialPreamble]
    .filter((part): part is string => Boolean(part))
    .join('\n\n');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Internal Error';
}

function invocationIdentity(
  threadId: string,
  canvasId?: string,
): ThreadIdentity {
  return { namespace: canvasAcpNamespace(canvasId ?? ''), threadId };
}

export class AgentThreadService {
  readonly inbox = new AgentInboxService(this);

  submit(
    options: AgentThreadInvocationOptions,
    source: InboxMessage['source'],
    request?: AgentRequest,
  ) {
    return this.inbox.submit(options, source, request);
  }

  async stopConversation(
    threadId: string,
    canvasId?: string,
    requestId?: string,
    reason?: 'steer',
  ) {
    canvasId ??= await this.inbox.resolveStopCanvas(threadId);
    if (canvasId && !reason) await this.inbox.pauseForStop(canvasId, threadId);
    const result = await this.stopAndWait(
      threadId,
      canvasId,
      requestId,
      reason,
    );
    if (canvasId && requestId && result.request?.accepted === false)
      await this.inbox.cancelUnacceptedRequest(canvasId, threadId, requestId);
    return result;
  }

  async messageStatus(
    canvasId: string,
    threadId: string,
    messageId: string,
    purpose?: 'delivery',
  ): Promise<AgentMessageStatus> {
    const message = canvasId
      ? await this.inbox.store.get(canvasId, threadId, messageId)
      : null;
    const identity = { threadId, messageId, requestId: messageId };
    if (message?.status === 'pending' || message?.status === 'dispatching')
      return {
        ...identity,
        received: true,
        status: message.status === 'pending' ? 'queued' : 'dispatching',
      };
    if (purpose === 'delivery') {
      const active = this.currentInvocation(threadId, canvasId);
      if (active?.requestId === messageId) {
        if (active.awaitingAgentEvent)
          return { ...identity, received: true, status: 'dispatching' };
        if (active.turnStartState?.started)
          return { ...identity, received: true, status: 'accepted' };
      }
    }
    const history = await agenetes.history(
      canvasAcpNamespace(canvasId),
      threadId,
      {
        withTail: true,
      },
    );
    const turn = history.turns.find(
      (turn) =>
        chatEnvelopeFromSubmission(turn.request)?.requestId ===
        (message?.payload.acceptance?.requestId ?? messageId),
    );
    if (turn) {
      const reason = turn.meta?.stopReason;
      const error = turn.transcript.find((entry) => entry.type === 'error');
      // A fast execution failure can race the receipt check after the agent replied.
      if (
        purpose === 'delivery' &&
        reason !== NOT_STARTED_STOP_REASON &&
        turn.transcript.some((entry) => entry.type !== 'error')
      )
        return { ...identity, received: true, status: 'accepted' };
      const failed =
        reason === 'error' || reason === NOT_STARTED_STOP_REASON || !!error;
      return {
        ...identity,
        received: true,
        ...(chatEnvelopeFromSubmission(turn.request)?.requestId === messageId
          ? { turnAccepted: true as const }
          : {}),
        status: turn.isIncomplete
          ? this.activeAcceptance(threadId, canvasId)?.requestId ===
            (message?.payload.acceptance?.requestId ?? messageId)
            ? 'accepted'
            : 'uncertain'
          : failed
            ? 'failed'
            : reason === 'cancelled' || reason === 'aborted'
              ? 'cancelled'
              : 'completed',
        acceptance: message?.payload.acceptance,
        ...(purpose === 'delivery' && error ? { error: error.data.error } : {}),
      };
    }
    if (!message) return { ...identity, received: null, status: 'unknown' };
    return {
      ...identity,
      received: true,
      status: message.status === 'completed' ? 'accepted' : message.status,
      acceptance: message.payload.acceptance,
      error: message.error,
    };
  }

  activeAcceptance(
    threadId: string,
    canvasId: string,
  ): AgentTurnAccepted | undefined {
    const state = this.currentInvocation(threadId, canvasId)?.turnStartState;
    return state?.started ? state.acceptance : undefined;
  }

  // Fence delayed POSTs for the lifetime of their server process.
  private readonly stoppedRequests = new Set<string>();
  private readonly activeInvocations = new Map<string, ActiveAgentInvocation>();
  private readonly pendingPreparations = new Map<
    string,
    Set<PendingAgentPreparation>
  >();

  constructor(
    private readonly dependencies: AgentThreadServiceDependencies = DEFAULT_DEPENDENCIES,
  ) {}

  private currentInvocation(
    threadId: string,
    canvasId?: string,
  ): ActiveAgentInvocation | undefined {
    if (canvasId !== undefined)
      return this.activeInvocations.get(
        threadIdentityKey(invocationIdentity(threadId, canvasId)),
      );
    // Legacy callers without a Space may use a unique current-Workspace run;
    // a colliding ID is insufficient to select or stop either conversation.
    const candidates = [...this.activeInvocations.values()].filter(
      (active) =>
        active.identity.threadId === threadId &&
        active.workspaceId === getWorkspaceHandle()?.workspaceId,
    );
    const pendingKeys = [...this.pendingPreparations.values()]
      .flatMap((pending) => [...pending])
      .filter(
        (pending) =>
          pending.identity.threadId === threadId &&
          pending.workspaceId === getWorkspaceHandle()?.workspaceId,
      )
      .map((pending) => threadIdentityKey(pending.identity));
    const keys = new Set([
      ...candidates.map((active) => threadIdentityKey(active.identity)),
      ...pendingKeys,
    ]);
    return keys.size === 1 && candidates.length === 1
      ? candidates[0]
      : undefined;
  }

  private isRequestStopped(
    threadId: string,
    canvasId: string | undefined,
    requestId: string,
  ): boolean {
    return (
      this.stoppedRequests.has(this.legacyRequestKey(threadId, requestId)) ||
      this.stoppedRequests.has(
        JSON.stringify([
          threadIdentityKey(invocationIdentity(threadId, canvasId)),
          requestId,
        ]),
      )
    );
  }

  private legacyRequestKey(threadId: string, requestId: string): string {
    // A local cancel may precede the POST that identifies its Space. Keep
    // that request tombstone within this Workspace; member HTTP controls
    // supply a Space and always take the qualified identity path instead.
    return JSON.stringify([
      'legacy-request',
      getWorkspaceHandle()?.workspaceId ?? null,
      threadId,
      requestId,
    ]);
  }

  beginPreparation(
    threadId: string,
    canvasId?: string,
    requestId?: string,
  ): {
    signal: AbortSignal;
    finish: () => void;
  } {
    const identity = invocationIdentity(threadId, canvasId);
    const key = threadIdentityKey(identity);
    const preparation: PendingAgentPreparation = {
      identity,
      workspaceId: getWorkspaceHandle()?.workspaceId,
      requestId,
      canvasId,
      abortController: new AbortController(),
    };
    if (requestId && this.isRequestStopped(threadId, canvasId, requestId))
      preparation.abortController.abort();
    const pending = this.pendingPreparations.get(key) ?? new Set();
    pending.add(preparation);
    this.pendingPreparations.set(key, pending);
    return {
      signal: preparation.abortController.signal,
      finish: () => {
        pending.delete(preparation);
        if (pending.size === 0) this.pendingPreparations.delete(key);
      },
    };
  }

  /**
   * Whether `threadId` is a conversation of this Space: the thread of one of
   * its Agent Nodes, or an external thread realised in it.
   *
   * Entry points that accept a thread id from a caller use this before
   * attributing Review records to it. It says the thread exists here, not
   * that the caller is that thread — callers sharing one machine credential
   * are one principal and cannot be told apart.
   */
  async ownsThread(canvasId: string, threadId: string): Promise<boolean> {
    try {
      if (await this.dependencies.resolveAgentNode(canvasId, threadId))
        return true;
    } catch (error) {
      // A missing Space or an ambiguous binding owns nothing.
      if (error instanceof AgentThreadResolutionError) return false;
      throw error;
    }
    return (
      (await this.dependencies.resolvePersistedExternalBinding(
        canvasId,
        threadId,
      )) !== null
    );
  }

  async resolveFixedTarget(
    canvasId: string | undefined,
    threadId: string,
  ): Promise<FixedAgentNodeTarget | null> {
    return canvasId
      ? this.dependencies.resolveFixedAgentNode(canvasId, threadId)
      : null;
  }

  async resolveTarget(
    canvasId: string | undefined,
    threadId: string,
  ): Promise<AgentNodeTarget | null> {
    return canvasId
      ? this.dependencies.resolveAgentNode(canvasId, threadId)
      : null;
  }

  async resolveExternalTarget(
    canvasId: string,
    threadId: string,
  ): Promise<ExternalAgentThreadTarget | null> {
    const fixedTarget = await this.resolveFixedTarget(canvasId, threadId);
    if (fixedTarget) {
      return fixedTarget.agentBinding.kind === 'external'
        ? { binding: fixedTarget.agentBinding, fixedTarget }
        : null;
    }
    const target = await this.dependencies.resolveAgentNode(canvasId, threadId);
    if (target?.agentBinding?.kind === 'external') {
      return { binding: target.agentBinding, fixedTarget: null };
    }
    const binding = await this.dependencies.resolvePersistedExternalBinding(
      canvasId,
      threadId,
    );
    return binding ? { binding, fixedTarget: null } : null;
  }

  async resolveBinding(options: {
    canvasId?: string;
    threadId: string;
    requestBinding?: AgentBinding;
    agentTarget?: AgentNodeTarget | null;
    fixedTarget?: FixedAgentNodeTarget | null;
  }): Promise<AgentBinding> {
    const persistedExternalBinding =
      !options.fixedTarget && options.canvasId
        ? await this.dependencies.resolvePersistedExternalBinding(
            options.canvasId,
            options.threadId,
          )
        : null;
    return (
      options.fixedTarget?.agentBinding ??
      options.agentTarget?.agentBinding ??
      persistedExternalBinding ??
      options.requestBinding ?? { kind: 'internal' }
    );
  }

  invokeSubmission(
    options: AgentThreadInvocationOptions & { submission: HuabuSubmission },
  ): Promise<AgentThreadInvocation> {
    return this.invoke(options);
  }

  async invoke(
    options: AgentThreadInvocationOptions,
  ): Promise<AgentThreadInvocation> {
    options.signal?.throwIfAborted();
    const identity = invocationIdentity(options.threadId, options.canvasId);
    const key = threadIdentityKey(identity);
    await this.dependencies.waitForTurnRelease(
      options.threadId,
      undefined,
      identity.namespace,
    );
    options.signal?.throwIfAborted();
    if (
      options.requestId &&
      this.isRequestStopped(
        options.threadId,
        options.canvasId,
        options.requestId,
      )
    )
      throw new AgentRequestStoppedError();
    const releaseTurn = this.dependencies.acquireTurn(
      options.threadId,
      identity.namespace,
    );
    if (!releaseTurn) throw new AgentThreadBusyError(options.threadId);

    const abortController = new AbortController();
    const signal = options.signal
      ? AbortSignal.any([options.signal, abortController.signal])
      : abortController.signal;
    let resolveTurnStarted!: (state: TurnStartState) => void;
    const turnStarted = new Promise<TurnStartState>((resolve) => {
      resolveTurnStarted = resolve;
    });
    const active: ActiveAgentInvocation = {
      identity,
      workspaceId: getWorkspaceHandle()?.workspaceId,
      requestId: options.requestId,
      canvasId: options.canvasId,
      abortController,
      turnStartState: null,
      turnStarted,
      resolveTurnStarted,
      phase: 'preparing',
    };
    const recordTurnStart = (state: TurnStartState): void => {
      if (active.turnStartState) return;
      active.turnStartState = state;
      resolveTurnStarted(state);
    };
    this.activeInvocations.set(key, active);

    const onAbort = () => {
      if (active.phase !== 'settled' && !active.outcome)
        active.phase = 'stopping';
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    const invocationToken = randomUUID();
    let agentTarget: AgentNodeTarget | null = null;
    let fixedTarget: FixedAgentNodeTarget | null = null;
    let binding: AgentBinding = options.requestBinding ?? { kind: 'internal' };
    let effectiveMode = options.mode;
    let externalRealization: RealizedExternalAgentThread | undefined;
    let envelope =
      typeof options.envelope === 'function' ? undefined : options.envelope;
    let submission = options.submission;
    let projected = false;
    let settled = false;
    const settle = async (
      terminal: 'done' | 'error',
      message?: string,
    ): Promise<void> => {
      if (settled) return;
      settled = true;
      terminal = active.outcome ?? terminal;
      message =
        active.outcome === 'error' ? (active.errorMessage ?? message) : message;
      active.phase = 'settled';
      recordTurnStart({ started: false });
      try {
        if (projected && agentTarget) {
          const terminalOptions =
            active.turnStartState?.started === true &&
            isCanvasIntent(envelope?.user.inputKind)
              ? { consumePendingInkIntentLabel: true }
              : undefined;
          if (terminal === 'error') {
            if (terminalOptions) {
              await this.dependencies.failLifecycle(
                agentTarget,
                message ?? 'Internal Error',
                invocationToken,
                terminalOptions,
              );
            } else {
              await this.dependencies.failLifecycle(
                agentTarget,
                message ?? 'Internal Error',
                invocationToken,
              );
            }
          } else {
            if (terminalOptions) {
              await this.dependencies.finishLifecycle(
                agentTarget,
                invocationToken,
                terminalOptions,
              );
            } else {
              await this.dependencies.finishLifecycle(
                agentTarget,
                invocationToken,
              );
            }
          }
        }
      } catch (error) {
        options.logger.error(
          { err: error, threadId: options.threadId, outcome: terminal },
          'Agent Node terminal projection failed',
        );
        throw error;
      } finally {
        signal.removeEventListener('abort', onAbort);
        if (this.activeInvocations.get(key) === active) {
          this.activeInvocations.delete(key);
        }
        releaseTurn();
      }
    };
    // The node says when its turn is stopped at a permission request, so
    // a page that is not streaming this conversation can show it.
    // `approvalWanted` is what the turn says now; `approvalShown` is what
    // the node was last written with. A failed write leaves them apart, so
    // the next event writes again.
    let approvalWanted = false;
    let approvalShown = false;
    let approvalWrites: Promise<void> = Promise.resolve();
    const showApproval = (): Promise<void> => {
      // One write at a time, each for the value wanted when it starts.
      approvalWrites = approvalWrites.then(async () => {
        if (!projected || !agentTarget || settled) return;
        const awaiting = approvalWanted;
        if (awaiting === approvalShown) return;
        try {
          await this.dependencies.approvalLifecycle(
            agentTarget,
            invocationToken,
            awaiting,
          );
          approvalShown = awaiting;
        } catch (error) {
          // The turn itself is unaffected; only the card is out of date.
          options.logger.warn(
            { err: error, threadId: options.threadId, awaiting },
            'Agent Node approval projection failed',
          );
        }
      });
      return approvalWrites;
    };
    const projectApproval = (awaiting: boolean): Promise<void> => {
      approvalWanted = awaiting;
      return showApproval();
    };
    const refreshApproval = (): Promise<void> => {
      if (
        approvalWanted &&
        agentTarget &&
        !this.dependencies.hasPendingPermissions(
          agentTarget.threadId,
          agentTarget.canvasId,
        )
      )
        approvalWanted = false;
      return showApproval();
    };
    active.refreshApproval = refreshApproval;
    const observeEvent = (event: AgentStreamEvent): Promise<void> =>
      event.type === AGENT_SSE_EVENTS.PermissionRequest
        ? projectApproval(true)
        : refreshApproval();
    let spacePrompt: string | undefined;
    let persistedSpacePrompt: PersistedSpacePrompt | undefined;
    let effectiveModelId = options.modelId;
    let effectiveReasoningEffort = options.reasoningEffort ?? undefined;
    try {
      // Resolve only after admission: a queued request must not execute an old draft.
      agentTarget = options.canvasId
        ? await this.dependencies.resolveAgentNode(
            options.canvasId,
            options.threadId,
          )
        : null;
      fixedTarget = await this.resolveFixedTarget(
        options.canvasId,
        options.threadId,
      );
      effectiveMode = !agentTarget?.invocationToken
        ? (agentTarget?.agentMode ?? options.mode)
        : options.mode;
      if (agentTarget) {
        binding =
          agentTarget.agentBinding ?? fixedTarget?.agentBinding ?? binding;
        agentNodeBinding.assertRequestedBinding(
          binding,
          options.requestBinding,
        );
        await this.dependencies.startLifecycle(
          agentTarget,
          options.content,
          invocationToken,
        );
        projected = true;
        if (binding.kind !== 'external') {
          persistedSpacePrompt =
            await this.dependencies.resolvePersistedSpacePrompt(
              agentTarget.canvasId,
              agentTarget.threadId,
            );
          const canonical = await this.dependencies.confirmBinding?.(
            agentTarget,
            { record: persistedSpacePrompt.record },
          );
          if (canonical)
            agentNodeBinding.assertRequestedBinding(canonical, binding);
          binding = canonical ?? binding;
          agentNodeBinding.assertRequestedBinding(
            binding,
            options.requestBinding,
          );
        }
      } else if (options.canvasId) {
        binding =
          (await this.dependencies.resolvePersistedExternalBinding(
            options.canvasId,
            options.threadId,
          )) ?? binding;
      }
      if (!signal.aborted && typeof options.envelope === 'function') {
        envelope = await options.envelope();
      }
      if (
        !signal.aborted &&
        isCanvasIntent(envelope?.user.inputKind) &&
        binding.kind === 'internal'
      ) {
        const liveTarget = agentTarget
          ? await this.dependencies.resolveAgentNode(
              agentTarget.canvasId,
              agentTarget.threadId,
            )
          : null;
        if (
          effectiveMode !== 'operate' ||
          liveTarget?.agentMode === 'ask' ||
          (agentTarget && liveTarget?.nodeId !== agentTarget.nodeId)
        )
          throw new InkAgentModeError();
      }
      if (signal.aborted) {
        await settle('done');
      } else if (binding.kind === 'external') {
        externalRealization = await this.dependencies.realizeExternal({
          threadId: options.threadId,
          canvasId: options.canvasId,
          requestedBinding: binding,
          requestedCwd: options.requestedCwd,
          requestedPreferences: options.requestedPreferences,
          agentTarget,
          fixedTarget,
          logger: options.logger,
          signal,
          turnLeaseHeld: true,
        });
        binding = externalRealization.binding;
      }
      if (
        !signal.aborted &&
        agentTarget &&
        options.canvasId &&
        binding.kind !== 'external'
      ) {
        const persisted =
          persistedSpacePrompt ??
          (await this.dependencies.resolvePersistedSpacePrompt(
            options.canvasId,
            options.threadId,
          ));
        if (persisted.realised) {
          spacePrompt = persisted.markdown;
        } else {
          const collected = await this.dependencies.collectSpacePrompt(
            options.canvasId,
            agentTarget.nodeId,
          );
          spacePrompt = collected?.markdown;
          if (
            collected &&
            (collected.diagnostics.truncated ||
              collected.diagnostics.truncatedNoteIds.length > 0 ||
              collected.diagnostics.omittedUnsupportedIds.length > 0 ||
              collected.diagnostics.omittedEmptyTextIds.length > 0 ||
              collected.diagnostics.omittedMissingIds.length > 0)
          ) {
            options.logger.warn(
              {
                canvasId: options.canvasId,
                threadId: options.threadId,
                spacePromptDiagnostics: collected.diagnostics,
              },
              'Space Prompt collection completed with diagnostics',
            );
          }
        }
      }
      const nodeLaunchOverrides =
        agentTarget?.launchOverrides ?? fixedTarget?.launchOverrides;
      if (
        !signal.aborted &&
        binding.kind !== 'external' &&
        (nodeLaunchOverrides?.model || nodeLaunchOverrides?.thoughtLevel)
      ) {
        const persisted =
          persistedSpacePrompt ??
          (options.canvasId
            ? await this.dependencies.resolvePersistedSpacePrompt(
                options.canvasId,
                options.threadId,
              )
            : { realised: false });
        if (!persisted.realised) {
          effectiveModelId ??= nodeLaunchOverrides.model;
          if (options.reasoningEffort === undefined) {
            effectiveReasoningEffort = nodeLaunchOverrides.thoughtLevel as
              | ReasoningEffort
              | undefined;
          }
        }
      }
      if (!signal.aborted && envelope && !submission) {
        submission = await prepareAgentSubmission({
          binding,
          envelope,
          threadId: options.threadId,
          canvasId: options.canvasId,
          modelId: effectiveModelId,
          resolveConversationTitle: this.dependencies.resolveConversationTitle,
          logger: options.logger,
        });
      }
    } catch (error) {
      const cancelled =
        signal.aborted &&
        (error === signal.reason ||
          (error instanceof Error && error.name === 'AbortError'));
      try {
        await settle(cancelled ? 'done' : 'error', errorMessage(error));
      } catch (projectionError) {
        options.logger.error(
          { err: projectionError, preparationError: error },
          'Preparation failed and its terminal projection also failed',
        );
        if (cancelled) throw projectionError;
      }
      if (!cancelled) throw error;
    }

    const effectiveOptions: EffectiveAgentThreadInvocationOptions = {
      ...options,
      modelId: effectiveModelId,
      reasoningEffort: effectiveReasoningEffort,
      agentTarget,
      envelope,
      submission,
      signal,
      spacePrompt,
      externalRealization,
      mode: effectiveMode,
      onExecutionCreated: agentTarget
        ? async () => {
            await this.dependencies.confirmBinding?.(agentTarget, {
              required: true,
            });
          }
        : undefined,
    };

    return {
      binding,
      fixedTarget,
      signal,
      acceptance: turnStarted.then((state) =>
        state.started ? (state.acceptance ?? null) : null,
      ),
      events: this.runInvocation(
        effectiveOptions,
        binding,
        fixedTarget,
        (acceptance) => {
          if (!signal.aborted) active.phase = 'executing';
          recordTurnStart({
            started: true,
            acceptance:
              acceptance && options.requestId
                ? { ...acceptance, requestId: options.requestId }
                : acceptance,
          });
        },
        settle,
        active,
        () => settled,
        observeEvent,
      ),
      dispose: (error) =>
        settle(
          error === undefined ? 'done' : 'error',
          error === undefined ? undefined : errorMessage(error),
        ),
    };
  }

  stop(threadId: string, canvasId?: string): boolean {
    const active = this.currentInvocation(threadId, canvasId);
    if (active?.outcome || active?.phase === 'settled') return false;
    const controller = active?.abortController;
    if (!controller || controller.signal.aborted) return false;
    controller.abort();
    return true;
  }

  async stopAndWait(
    threadId: string,
    canvasId?: string,
    requestId?: string,
    reason?: 'steer',
  ): Promise<StopThreadResponse> {
    // A turn interrupted for a steer says so through its signal, so the driver
    // ends it as `steered`, not as the user's stop.
    const abortReason = reason === 'steer' ? STEER_ABORT_REASON : undefined;
    const workspaceId = getWorkspaceHandle()?.workspaceId;
    const active = this.currentInvocation(threadId, canvasId);
    const candidates = [...this.pendingPreparations.values()]
      .flatMap((pending) => [...pending])
      .filter(
        (preparation) =>
          preparation.identity.threadId === threadId &&
          preparation.workspaceId === workspaceId &&
          (canvasId === undefined || preparation.canvasId === canvasId),
      );
    const keys = new Set(
      candidates.map((preparation) => threadIdentityKey(preparation.identity)),
    );
    for (const invocation of this.activeInvocations.values())
      if (
        invocation.identity.threadId === threadId &&
        invocation.workspaceId === workspaceId &&
        (canvasId === undefined || invocation.canvasId === canvasId)
      )
        keys.add(threadIdentityKey(invocation.identity));
    if (keys.size > 1)
      return {
        stopped: false,
        acceptance: null,
        ...(requestId ? { request: { id: requestId, accepted: false } } : {}),
      };
    const pending = candidates.filter(
      (preparation) =>
        !preparation.abortController.signal.aborted &&
        (requestId === undefined || preparation.requestId === requestId),
    );
    if (requestId) {
      const identity =
        active?.identity ??
        pending[0]?.identity ??
        invocationIdentity(threadId, canvasId);
      this.stoppedRequests.add(
        canvasId === undefined && keys.size === 0
          ? this.legacyRequestKey(threadId, requestId)
          : JSON.stringify([threadIdentityKey(identity), requestId]),
      );
    }
    for (const preparation of pending)
      preparation.abortController.abort(abortReason);

    if (
      active &&
      (!active.abortController.signal.aborted || requestId !== undefined) &&
      (requestId === undefined || active.requestId === requestId) &&
      (canvasId === undefined || active.canvasId === canvasId)
    ) {
      const stopped =
        !active.abortController.signal.aborted || pending.length > 0;
      const phaseAtStop = active.phase;
      active.abortController.abort(abortReason);
      if (phaseAtStop === 'preparing') {
        const state = { started: false as const };
        active.resolveTurnStarted(state);
        active.turnStartState = state;
      }
      const state = active.turnStartState ?? (await active.turnStarted);
      return {
        stopped,
        acceptance: state.started && state.acceptance ? state.acceptance : null,
        ...(requestId
          ? {
              request: {
                id: requestId,
                accepted:
                  (state.started && !!state.acceptance) ||
                  (await this.dependencies.hasAcceptedRequest(
                    threadId,
                    canvasId,
                    requestId,
                  )),
              },
            }
          : {}),
      };
    }

    return {
      stopped: pending.length > 0,
      acceptance: null,
      ...(requestId
        ? {
            request: {
              id: requestId,
              accepted: await this.dependencies.hasAcceptedRequest(
                threadId,
                canvasId,
                requestId,
              ),
            },
          }
        : {}),
    };
  }

  /**
   * A permission request of this thread was answered: the node stops
   * saying it waits for the person unless another request is still open.
   */
  async permissionAnswered(threadId: string, canvasId?: string): Promise<void> {
    await this.currentInvocation(threadId, canvasId)?.refreshApproval?.();
  }

  /**
   * The id the conversation's history gives the turn `threadId` is running
   * in this Space, or nothing when it runs none: a write made between turns
   * belongs to no turn.
   *
   * It is the id of the group in flight on the thread's newest history
   * page, which is the id that turn keeps once it is folded. Reading that
   * page materializes the turn's event log, so it is read once per run and
   * the answer kept with the run, not once per write.
   */
  async sourceTurn(
    canvasId: string,
    threadId: string,
  ): Promise<string | undefined> {
    const active = this.currentInvocation(threadId, canvasId);
    if (!active || active.canvasId !== canvasId) return undefined;
    // A write that arrives before the turn has begun belongs to no turn, and
    // must not wait for one that may never begin.
    if (!active.turnStartState?.started) return undefined;
    active.sourceTurn ??= (async () => {
      const page = await agenetes.historyPage(
        canvasAcpNamespace(canvasId),
        threadId,
        { limit: 1, withTail: true },
      );
      const latest = page.groups[page.groups.length - 1];
      return latest?.isActive ? latest.id : undefined;
    })();
    try {
      return await active.sourceTurn;
    } catch (error) {
      // A read that failed is tried again by the run's next write.
      active.sourceTurn = undefined;
      throw error;
    }
  }

  isActive(threadId: string, canvasId?: string): boolean {
    const active = this.currentInvocation(threadId, canvasId);
    if (!active) return false;
    return active.canvasId === canvasId;
  }

  /**
   * Return all Space IDs in the active Workspace that currently hold an
   * in-memory running or preparing Agent turn.
   */
  activeCanvasIds(threadId?: string): Set<string> {
    return new Set(
      [...this.activeCanvasScopes(threadId)].filter(
        (id): id is string => id !== undefined,
      ),
    );
  }

  /** Include the unnamed scope when resolving ownership of a local Stop. */
  activeCanvasScopes(threadId?: string): Set<string | undefined> {
    const workspaceId = getWorkspaceHandle()?.workspaceId;
    const ids = new Set<string | undefined>();
    for (const invocation of this.activeInvocations.values()) {
      if (
        invocation.workspaceId === workspaceId &&
        (threadId === undefined || invocation.identity.threadId === threadId) &&
        invocation.phase !== 'settled' &&
        !invocation.outcome
      ) {
        ids.add(invocation.canvasId || undefined);
      }
    }
    for (const preparations of this.pendingPreparations.values()) {
      for (const preparation of preparations) {
        if (
          preparation.workspaceId === workspaceId &&
          (threadId === undefined ||
            preparation.identity.threadId === threadId) &&
          !preparation.abortController.signal.aborted
        ) {
          ids.add(preparation.canvasId || undefined);
        }
      }
    }
    return ids;
  }

  async waitForTurnStart(
    threadId: string,
    canvasId?: string,
  ): Promise<boolean> {
    const active = this.currentInvocation(threadId, canvasId);
    if (!active || (canvasId !== undefined && active.canvasId !== canvasId)) {
      return false;
    }
    return active.turnStarted.then((state) => state.started);
  }

  private async *runInvocation(
    options: EffectiveAgentThreadInvocationOptions,
    binding: AgentBinding,
    fixedTarget: FixedAgentNodeTarget | null,
    onTurnStarted: (acceptance?: AgentTurnAccepted) => void,
    settle: (terminal: 'done' | 'error', message?: string) => Promise<void>,
    active: ActiveAgentInvocation,
    isSettled: () => boolean,
    observeEvent: (event: AgentStreamEvent) => Promise<void>,
  ): AsyncGenerator<AgentStreamEvent, void> {
    let runError: unknown;
    let eventError: string | null = null;
    let sawDone = false;

    try {
      if (isSettled()) return;
      if (options.signal.aborted) {
        await settle('done');
        return;
      }
      active.phase = 'dispatching';
      active.awaitingAgentEvent = binding.kind === 'external';
      const stream = this.createDispatchStream(
        options,
        binding,
        fixedTarget,
        onTurnStarted,
      );
      try {
        for await (const event of stream) {
          if (event.type !== AGENT_SSE_EVENTS.Error)
            active.awaitingAgentEvent = false;
          if (event.type === AGENT_SSE_EVENTS.Done) {
            sawDone = true;
            active.outcome = 'done';
          }
          if (event.type === AGENT_SSE_EVENTS.Error) {
            eventError = event.data.error || 'Internal Error';
            if (!sawDone && !options.signal.aborted) {
              active.outcome = 'error';
              active.errorMessage = eventError;
            }
          }
          await observeEvent(event);
          yield event;
        }
      } catch (error) {
        runError = error;
        if (!sawDone && !options.signal.aborted && !active.outcome) {
          active.outcome = 'error';
          active.errorMessage = errorMessage(error);
        }
      }

      const failed =
        active.outcome === 'error' ||
        (!sawDone &&
          !options.signal.aborted &&
          Boolean(runError || eventError));
      await settle(
        failed ? 'error' : 'done',
        runError ? errorMessage(runError) : (eventError ?? undefined),
      );

      if (runError) throw runError;
    } finally {
      await settle(
        options.signal.aborted ? 'done' : 'error',
        'Invocation stream was not drained',
      );
    }
  }

  private async *createDispatchStream(
    options: EffectiveAgentThreadInvocationOptions,
    binding: AgentBinding,
    fixedTarget: FixedAgentNodeTarget | null,
    onTurnStarted: (acceptance?: AgentTurnAccepted) => void,
  ): AsyncGenerator<AgentStreamEvent, unknown> {
    if (!options.envelope) throw new Error('Invocation input was not prepared');
    if (binding.kind === 'external') {
      if (!options.externalRealization) {
        throw new Error(
          `External thread ${options.threadId} was not canonically realized`,
        );
      }
      return yield* this.dependencies.runExternal({
        handle: options.externalRealization.handle,
        binding,
        threadId: options.threadId,
        canvasId: options.canvasId,
        envelope: options.envelope,
        submission: options.submission,
        overlay: emptyAcpOverlay(),
        signal: options.signal,
        logger: options.logger,
        debugPrompt: options.debugPrompt,
        onTurnStarted,
        inkIntentOwnerNodeId: options.agentTarget?.nodeId,
      });
    }

    const skillDispatch = planSkillDispatch(options.envelope.skills.resolved);
    if (skillDispatch.closeLiveHandle) {
      await this.dependencies.closeHandle(options.threadId, options.canvasId);
    }
    const runsSkillAuthoring = skillDispatch.closeLiveHandle;
    return yield* this.dependencies.runInternal({
      scope: options.mode,
      workloadType: skillDispatch.workloadType,
      modelRole: skillDispatch.modelRole,
      hasImage: runsSkillAuthoring
        ? envelopeHasImage(options.envelope)
        : undefined,
      threadId: options.threadId,
      canvasId: options.canvasId,
      envelope: options.envelope,
      submission: options.submission,
      context: {
        systemPrompt: buildAgentSystemPrompt({
          canvasId: options.canvasId,
          mode: options.mode,
          additionalInitialPreamble:
            options.agentTarget?.launchOverrides?.additionalInitialPreamble ??
            fixedTarget?.launchOverrides?.additionalInitialPreamble,
          spacePrompt: options.spacePrompt,
        }),
        messages: [],
        tools: [],
      },
      modelId: options.modelId,
      spacePrompt: options.spacePrompt,
      inkIntentOwnerNodeId: options.agentTarget?.nodeId,
      reasoningEffort: options.reasoningEffort,
      maxIterations: 20,
      signal: options.signal,
      logger: options.logger,
      debugPrompt: options.debugPrompt,
      onTurnStarted,
      onExecutionCreated: options.onExecutionCreated,
    });
  }
}

export const agentThreadService = new AgentThreadService();

// The executor names, on what an Agent's write makes or changes, the turn
// the write was made in; this module knows which turn a thread is running.
setSourceTurnProvider((canvasId, threadId) =>
  agentThreadService.sourceTurn(canvasId, threadId),
);
