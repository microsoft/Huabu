// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * One Space's router: a long-lived external-agent conversation that answers
 * "who handles this message?" with one JSON decision.
 *
 * It keeps a process warm so the answer costs one model round trip, not a
 * cold start. Every request carries all it needs, so the conversation's
 * history is never relied on; when it grows large it is compacted between
 * requests, and a request that arrives meanwhile waits. A turn that fails or
 * is cut off leaves the session in an unknown state, so the router marks
 * itself unhealthy and the pool replaces it rather than reusing it.
 *
 * Lifecycle: `start()` creates the session and warms it; requests run one at
 * a time; `stop()` closes the session.
 */

import { emptyAcpOverlay } from '@agenetes/acp-driver';
import { getAgentProfileRegistry } from '@agenetes/agentlet-host';

import { routerDecisionSchema } from '@huabu/shared';

import {
  extractJsonObject,
  renderRouterRequest,
  ROUTER_SYSTEM_PROMPT,
  ROUTER_WARMUP_MESSAGE,
} from './router-prompt.js';
import { getLogger } from '../../../utils/logger.js';
import { canvasAcpNamespace } from '../../workspace/paths.js';
import {
  profileSnapshot,
  recipeFromProfileSnapshot,
} from '../acp/profile-snapshot.js';
import { agenetes, EXTERNAL_DRIVER_KIND } from '../agenetes/drivers.js';
import { requireSelectableAgentProfile } from '../selectable-agent-profile.js';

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
  /** Compact the conversation once it holds this many tokens. */
  compactAtTokens: number;
}

/** What a router is doing, for the page's progress line. */
export type RouterPhase = 'compacting' | 'thinking';

interface Turn {
  text: string;
  /** Tokens the conversation holds after this turn, when the harness said. */
  usedTokens: number | null;
  /** Set when the turn must not be trusted. */
  failure?: RouterError;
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
  private compacting = false;
  private unhealthy = false;
  private lastActivity = Date.now();

  constructor(
    readonly spaceId: string,
    private readonly config: RouterConfig,
  ) {}

  /** Whether a request is queued or running; a busy router is not reclaimed. */
  get busy(): boolean {
    return this.pending > 0 || this.compacting;
  }

  /** False once a turn failed; the pool replaces the router. */
  get healthy(): boolean {
    return !this.unhealthy && this.handle !== null;
  }

  get idleMs(): number {
    return Date.now() - this.lastActivity;
  }

  /** Create the session and send the warm-up request. */
  async start(): Promise<void> {
    const { profileId } = this.config;
    const selected = await requireSelectableAgentProfile(profileId);
    const stored = await getAgentProfileRegistry()?.getProfile(profileId);
    if (!stored) throw new Error(`Agent Profile ${profileId} is unavailable`);
    const profile = profileSnapshot(stored);
    const threadId = `space-router-${Date.now().toString(36)}`;
    const spec: AcpCreateSpec = {
      kind: EXTERNAL_DRIVER_KIND,
      workloadType: 'Deployment',
      threadId,
      // The Space's own namespace, as for any conversation of that Space.
      namespace: canvasAcpNamespace(this.spaceId),
      spec: {
        binding: { profileId, alias: selected.alias },
        agentletId: profile.agentletId,
        profileExecutionRevision: profile.executionRevision,
        cwd: profile.workingDirPath,
        recipe: recipeFromProfileSnapshot(profile, selected.alias),
        launchPolicy: {
          // Held by the pool, not by the agentlet's idle timeout or its limit.
          idleTimeoutSecs: 0,
          reserved: true,
          sessionNewMeta: sessionMeta(),
        },
      },
    };
    const handle = await agenetes.create(spec);
    const warm = await this.runTurn(
      handle,
      renderRouterRequest(this.spaceId, ROUTER_WARMUP_MESSAGE, []),
      this.config.turnTimeoutMs * 4,
    );
    if (warm.failure) {
      await Promise.resolve(handle.close()).catch(() => undefined);
      throw warm.failure;
    }
    this.handle = handle;
    this.usedTokens = warm.usedTokens ?? 0;
    this.lastActivity = Date.now();
  }

  async stop(): Promise<void> {
    const handle = this.handle;
    this.handle = null;
    if (handle) await Promise.resolve(handle.close()).catch(() => undefined);
  }

  /**
   * Answer one message. Requests queue and run one at a time. `signal` is the
   * caller's deadline: when it fires the turn is cancelled and the router
   * becomes unhealthy.
   */
  decide(
    message: string,
    workers: readonly RouterWorker[],
    options: { signal: AbortSignal; onPhase?: (phase: RouterPhase) => void },
  ): Promise<RouterDecision> {
    this.pending += 1;
    if (this.compacting) options.onPhase?.('compacting');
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
    options: { signal: AbortSignal; onPhase?: (phase: RouterPhase) => void },
  ): Promise<RouterDecision> {
    const handle = this.handle;
    if (!handle || this.unhealthy) {
      throw new RouterError('router_unavailable', 'The router is not running');
    }
    options.signal.throwIfAborted();
    options.onPhase?.('thinking');
    this.lastActivity = Date.now();
    const turn = await this.runTurn(
      handle,
      renderRouterRequest(this.spaceId, message, workers),
      this.config.turnTimeoutMs,
      options.signal,
    );
    this.lastActivity = Date.now();
    if (turn.failure) {
      // A cancelled or failed turn leaves the session in an unknown state.
      this.unhealthy = true;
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
    if (this.compacting) return;
    this.compacting = true;
    this.tail = this.tail.then(async () => {
      const handle = this.handle;
      try {
        if (!handle || this.unhealthy) return;
        const turn = await this.runTurn(
          handle,
          '/compact',
          this.config.turnTimeoutMs * 6,
        );
        if (turn.failure) {
          log.warn({ error: turn.failure }, 'Router compaction failed');
          this.unhealthy = true;
          return;
        }
        this.usedTokens = turn.usedTokens ?? 0;
      } finally {
        this.compacting = false;
      }
    });
  }

  private async runTurn(
    handle: NonNullable<SpaceRouter['handle']>,
    prompt: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<Turn> {
    const result: Turn = { text: '', usedTokens: null };
    const controller = new AbortController();
    const abort = (error: RouterError) => {
      result.failure ??= error;
      controller.abort(error);
    };
    const timer = setTimeout(
      () => abort(new RouterError('timeout', 'The router timed out')),
      timeoutMs,
    );
    const onCallerAbort = () =>
      abort(new RouterError('timeout', 'The router was cancelled'));
    signal?.addEventListener('abort', onCallerAbort, { once: true });
    const ctx: AcpTurnCtx = {
      overlay: emptyAcpOverlay(),
      signal: controller.signal,
      logger: log,
    };
    try {
      for await (const event of handle.run(
        {
          type: 'huabu.space-router',
          content: prompt,
          rendered: [{ type: 'text', text: prompt }],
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
    } catch (error) {
      result.failure ??=
        controller.signal.reason instanceof RouterError
          ? controller.signal.reason
          : new RouterError(
              'router_unavailable',
              error instanceof Error ? error.message : String(error),
            );
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onCallerAbort);
    }
    return result;
  }
}
