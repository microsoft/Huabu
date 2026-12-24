// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * One Space's router: a long-lived external-agent conversation that answers
 * "who handles this message?" with one JSON decision.
 *
 * It keeps a process warm so the answer costs one model round trip, not a
 * cold start. Every request carries all it needs, so the conversation's
 * history is never relied on; when it grows large it is compacted between
 * requests, and a request that arrives meanwhile waits. A failed turn leaves
 * the session unhealthy unless cancellation was confirmed.
 *
 * Lifecycle: `start()` connects without a turn; requests run one at
 * a time; `stop()` closes the session.
 */

import { createHash } from 'node:crypto';

import { AcpServiceError, emptyAcpOverlay } from '@agenetes/acp-driver';
import { getAgentProfileRegistry } from '@agenetes/agentlet-host';

import { routerDecisionSchema } from '@huabu/shared';

import {
  extractJsonObject,
  renderRouterRequest,
  ROUTER_SYSTEM_PROMPT,
} from './router-prompt.js';
import { routerThreadIdFor } from './router-thread-id.js';
import { getLogger } from '../../../utils/logger.js';
import { canvasAcpNamespace } from '../../workspace/paths.js';
import {
  profileSnapshot,
  recipeFromProfileSnapshot,
} from '../acp/profile-snapshot.js';
import { agenetes, EXTERNAL_DRIVER_KIND } from '../agenetes/drivers.js';
import { requireSelectableAgentProfile } from '../selectable-agent-profile.js';

import type { RouterImage } from './router-images.js';
import type { AcpCreateSpec, AcpTurnCtx } from '@agenetes/acp-driver';
import type {
  RouterDecision,
  RouterWorker,
  SpaceDispatchDegradedReason,
} from '@huabu/shared';

const log = getLogger('space-router');

/** Tools the router may call: reading is harmless, anything else aborts the turn. */
const READ_ONLY_TOOLS = ['Read', 'Grep', 'Glob'];
const READ_TOOL_KINDS = ['read', 'search'];

/** Why a router could not give a usable decision. */
export class RouterError extends Error {
  constructor(
    readonly reason: SpaceDispatchDegradedReason,
    message: string,
  ) {
    super(message);
    this.name = 'RouterError';
  }
}

export interface RouterConfig {
  profileId: string;
  /** A turn that takes longer than this is cancelled. */
  turnTimeoutMs: number;
  /** A compaction that takes longer than this fails and the session is replaced. */
  compactTimeoutMs: number;
  /** Compact the conversation once it holds this many tokens. */
  compactAtTokens: number;
}

/** Per-request inputs, never reused for compaction. */
export interface RouterOptions {
  signal: AbortSignal;
  onPhase?: (phase: 'starting' | 'compacting' | 'thinking') => void;
  images?: RouterImage[];
}

interface Turn {
  text: string;
  /** Tokens the conversation holds after this turn, when the harness said. */
  usedTokens: number | null;
  /** Set when the turn must not be trusted. */
  failure?: RouterError;
  /** The turn was cancelled and the session confirmed it by ending the turn: the session is still good. */
  cancelledCleanly?: boolean;
}

/** How long a cancelled turn has to end before the session is given up on. */
const CANCEL_GRACE_MS = 3_000;
const START_TIMEOUT_MS = 60_000;
/**
 * The thread a Space's router uses. A replacement with the same Profile,
 * prompt and session options reuses its record instead of adding another; a
 * stored thread restores the workload it was made with, so a changed Profile or
 * prompt gets a thread of its own rather than silently running the old one.
 */
function routerThreadId(
  profileId: string,
  execution: { agentletId: string; executionRevision?: number | string },
): string {
  // The device, directory and model a Profile runs on are part of the thread's
  // stored workload: a Profile edited in any of them must not meet the old one.
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        // Never resume a router whose history includes a synthetic first turn.
        'session-only-v1',
        profileId,
        execution.agentletId,
        execution.executionRevision,
        sessionMeta(),
      ]),
    )
    .digest('hex')
    .slice(0, 12);
  return routerThreadIdFor(digest);
}

/**
 * The harness's own session options for `session/new`: only the read-only
 * tools, no user or project settings, no follow-up prompt suggestions (an
 * extra model call after every turn), and the router's prompt as the system
 * prompt. A router that carries the harness's full context answers far slower.
 */
function sessionMeta(): Record<string, unknown> {
  return {
    systemPrompt: ROUTER_SYSTEM_PROMPT,
    claudeCode: {
      options: {
        tools: READ_ONLY_TOOLS,
        settingSources: [],
        promptSuggestions: false,
      },
    },
  };
}

export class SpaceRouter {
  private handle: Awaited<ReturnType<typeof agenetes.create>> | null = null;
  private tail: Promise<unknown> = Promise.resolve();
  private pending = 0;
  private usedTokens = 0;
  /** A compaction is queued or running: a request arriving now waits for it. */
  private compactQueued = false;
  private failure?: RouterError;

  private readonly namespace: ReturnType<typeof canvasAcpNamespace>;
  /** Set when `start` reads the Profile; the same Profile and options give the same one. */
  private threadId: string | null = null;

  constructor(
    readonly spaceId: string,
    private readonly config: RouterConfig,
  ) {
    this.namespace = canvasAcpNamespace(spaceId);
  }

  /** Whether a request is queued or running; a busy router is not reclaimed. */
  get busy(): boolean {
    return this.pending > 0 || this.compactQueued;
  }

  /** False once a turn failed; the pool replaces the router. */
  get healthy(): boolean {
    return !this.failure && this.handle !== null;
  }

  /** Prepare the reserved session without submitting or recording a turn. */
  async start(): Promise<void> {
    const { profileId } = this.config;
    const selected = await requireSelectableAgentProfile(profileId);
    const stored = await getAgentProfileRegistry()?.getProfile(profileId);
    if (!stored) throw new Error(`Agent Profile ${profileId} is unavailable`);
    const profile = profileSnapshot(stored);
    const threadId = routerThreadId(profileId, profile);
    this.threadId = threadId;
    // A handle left by a router that was not closed cleanly would answer for this thread.
    await agenetes.close(threadId, this.namespace).catch(() => undefined);
    const spec: AcpCreateSpec = {
      kind: EXTERNAL_DRIVER_KIND,
      workloadType: 'Deployment',
      threadId,
      // The Space's own namespace, as for any conversation of that Space.
      namespace: this.namespace,
      spec: {
        binding: { profileId, alias: selected.alias },
        agentletId: profile.agentletId,
        profileExecutionRevision: profile.executionRevision,
        cwd: profile.workingDirPath,
        recipe: recipeFromProfileSnapshot(profile, selected.alias),
        // An absent field is repaired with the chat assistant's bootstrap on restart.
        initialPreamble: [],
        launchPolicy: {
          // Held by the pool, not by the agentlet's idle timeout or its limit.
          idleTimeoutSecs: 0,
          reserved: true,
          sessionNewMeta: sessionMeta(),
        },
      },
    };
    const handle = await agenetes.create(spec);
    if (!handle.prepare)
      throw new RouterError(
        'router_unavailable',
        'ACP preparation is unavailable',
      );
    const ctx: AcpTurnCtx = { overlay: emptyAcpOverlay(), logger: log };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        handle.prepare(ctx),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(new RouterError('timeout', 'Router startup timed out')),
            START_TIMEOUT_MS,
          );
        }),
      ]);
      this.handle = handle;
    } catch (error) {
      if (error instanceof AcpServiceError && error.code === 'connect_timeout')
        throw new RouterError('timeout', 'Router connection timed out');
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async stop(): Promise<void> {
    this.handle = null;
    // Never started far enough to have a thread: nothing to close.
    if (!this.threadId) return;
    await agenetes
      .close(this.threadId, this.namespace)
      .catch((error: unknown) =>
        log.warn(
          { error, spaceId: this.spaceId },
          'Router session did not close',
        ),
      );
  }

  /**
   * Answer one message. Requests queue and run one at a time. `signal` is the
   * caller's deadline: when it fires the turn is cancelled.
   */
  decide(
    message: string,
    workers: readonly RouterWorker[],
    options: RouterOptions,
  ): Promise<RouterDecision> {
    this.pending += 1;
    // A request that arrives while a compaction is queued or running waits for it.
    if (this.compactQueued) options.onPhase?.('compacting');
    const run = this.tail.then(() => this.serve(message, workers, options));
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run.finally(() => {
      this.pending -= 1;
    });
  }

  private async serve(
    message: string,
    workers: readonly RouterWorker[],
    options: RouterOptions,
  ): Promise<RouterDecision> {
    const handle = this.handle;
    // A queued request can have waited behind a compaction that timed out.
    if (this.failure?.reason === 'timeout') throw this.failure;
    if (!handle || this.failure) {
      throw new RouterError('router_unavailable', 'The router is not running');
    }
    // A caller that gave up while this waited its turn has nothing to wait for.
    if (options.signal.aborted)
      throw new RouterError('timeout', 'The caller stopped waiting');
    options.onPhase?.('thinking');
    const turn = await this.runTurn(
      handle,
      renderRouterRequest(this.spaceId, message, workers),
      this.config.turnTimeoutMs,
      options.signal,
      options.images,
    );
    if (turn.failure) {
      // A turn that was only cancelled and ended when told to leaves a session
      // that is as good as before: every request carries all it needs. Any
      // other failure leaves it in an unknown state.
      if (!turn.cancelledCleanly) this.failure = turn.failure;
      throw turn.failure;
    }
    this.noteUsage(turn.usedTokens);
    const parsed = routerDecisionSchema.safeParse(extractJsonObject(turn.text));
    if (!parsed.success || parsed.data.spaceId !== this.spaceId) {
      throw new RouterError(
        'invalid_decision',
        'The router did not answer with a valid decision',
      );
    }
    return parsed.data;
  }

  private noteUsage(usedTokens: number | null): void {
    if (usedTokens !== null) this.usedTokens = usedTokens;
    if (this.usedTokens >= this.config.compactAtTokens) this.compact();
  }

  /** Queue a compaction behind the requests already waiting. */
  private compact(): void {
    if (this.compactQueued) return;
    this.compactQueued = true;
    this.tail = this.tail.then(async () => {
      const handle = this.handle;
      try {
        if (!handle || this.failure) return;
        const turn = await this.runTurn(
          handle,
          '/compact',
          this.config.compactTimeoutMs,
        );
        if (turn.failure) {
          log.warn({ error: turn.failure }, 'Router compaction failed');
          this.failure = turn.failure;
          return;
        }
        this.usedTokens = turn.usedTokens ?? 0;
      } finally {
        this.compactQueued = false;
      }
    });
  }

  private async runTurn(
    handle: NonNullable<SpaceRouter['handle']>,
    prompt: string,
    timeoutMs: number,
    signal?: AbortSignal,
    images: RouterImage[] = [],
  ): Promise<Turn> {
    const result: Turn = { text: '', usedTokens: null };
    const controller = new AbortController();
    let stuck: () => void = () => undefined;
    const gaveUp = new Promise<void>((resolve) => {
      stuck = resolve;
    });
    let grace: NodeJS.Timeout | undefined;
    const abort = (error: RouterError) => {
      result.failure ??= error;
      if (controller.signal.aborted) return;
      controller.abort(error);
      // The turn is told to stop; it has a moment to say it has.
      grace = setTimeout(stuck, CANCEL_GRACE_MS);
    };
    const timer = setTimeout(
      () => abort(new RouterError('timeout', 'The router timed out')),
      timeoutMs,
    );
    const onCallerAbort = () =>
      abort(new RouterError('timeout', 'The caller stopped waiting'));
    if (signal?.aborted) onCallerAbort();
    else signal?.addEventListener('abort', onCallerAbort, { once: true });
    const ctx: AcpTurnCtx = {
      overlay: emptyAcpOverlay(),
      signal: controller.signal,
      logger: log,
    };
    const consume = (async () => {
      try {
        for await (const event of handle.run(
          {
            type: 'huabu.space-router',
            content: prompt,
            rendered: images.length
              ? [
                  {
                    type: 'parts',
                    parts: [{ type: 'text', text: prompt }, ...images],
                  },
                ]
              : [{ type: 'text', text: prompt }],
          },
          ctx,
        )) {
          if (event.type === 'text_delta') {
            result.text += event.data.content;
          } else if (event.type === 'session_usage_update') {
            result.usedTokens = event.data.used;
          } else if (event.type === 'tool_call') {
            // Anything but a read is refused at once.
            if (!READ_TOOL_KINDS.includes(event.data.toolKind ?? ''))
              abort(new RouterError('tool_used', 'The router used a tool'));
          } else if (event.type === 'permission_request') {
            abort(
              new RouterError('tool_used', 'The router asked for permission'),
            );
          } else if (event.type === 'error') {
            result.failure ??= new RouterError(
              'router_unavailable',
              event.data.error,
            );
          }
        }
        return 'ended' as const;
      } catch (error) {
        // The turn ending because it was told to is not a failure of the session.
        if (controller.signal.aborted && error === controller.signal.reason)
          return 'ended' as const;
        result.failure ??= new RouterError(
          'router_unavailable',
          error instanceof Error ? error.message : String(error),
        );
        return 'broken' as const;
      }
    })();
    try {
      const outcome = await Promise.race([
        consume,
        gaveUp.then(() => 'stuck' as const),
      ]);
      // Only a timeout or the caller leaving, confirmed by the turn ending,
      // keeps the session; a tool call or an error does not.
      result.cancelledCleanly =
        outcome === 'ended' &&
        result.failure?.reason === 'timeout' &&
        controller.signal.aborted;
    } finally {
      clearTimeout(timer);
      clearTimeout(grace);
      signal?.removeEventListener('abort', onCallerAbort);
    }
    return result;
  }
}
