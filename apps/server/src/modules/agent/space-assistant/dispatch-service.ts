// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * The Space Assistant's dispatch service: takes a person's message from
 * "accepted" to "a worker is working on it", on the Server.
 *
 * A dispatch is a durable record (`dispatch-store.ts`) that moves
 * `queued → decided → done | failed`. The router decides, the decision is
 * recorded together with the ids a new worker will use, and only then is it
 * carried out (`dispatch-delivery.ts`); a delivery that fails or is cut off by
 * a restart runs again and finds what already happened. The page only
 * watches, so closing it changes nothing.
 *
 * A router that cannot answer in time never blocks the message: the dispatch
 * is decided as "a new worker, on the person's own Agent" and says why.
 *
 * Work for one Workspace runs inside that Workspace's scope; a dispatch left
 * open by a restart is picked up when its Workspace next calls in (or at once
 * in local mode).
 */

import { createId } from '@huabu/shared';

import {
  deliverNewWorker,
  deliverToWorker,
  DeliveryLater,
  WorkerGoneError,
} from './dispatch-delivery.js';
import { dispatchStore } from './dispatch-store.js';
import { routerPool } from './router-pool.js';
import { workerIndex } from './router-prompt.js';
import { RouterError } from './router-session.js';
import {
  getSpaceAssistantSettings,
  resolveRouterProfileId,
} from './settings.js';
import { readSpaceWorkers } from './worker-table.js';
import { getLogger } from '../../../utils/logger.js';
import { personalOwnerKey } from '../../identity/personal-settings.js';
import { getWorkspaceHandle } from '../../workspace.js';
import { SteerUnconfirmedError } from '../acp/steer.js';

import type { DispatchRecord } from './dispatch-store.js';
import type { SpaceWorker } from './worker-table.js';
import type {
  RouterDecision,
  SpaceDispatchBody,
  SpaceDispatchDegradedReason,
  SpaceDispatchPhase,
  SpaceDispatchView,
} from '@huabu/shared';

const log = getLogger('space-dispatch');

/** How long the router may take before the person's own Agent takes over. */
const DECIDE_DEADLINE_MS = 12_000;
/** Failed deliveries tried before the dispatch is reported failed. */
const MAX_ATTEMPTS = 5;
/** How long a message waits for a worker that cannot take it mid-turn. */
const WAIT_FOR_WORKER_MS = 15 * 60_000;
const LATER_MS = 2_000;
const MAX_PARALLEL = 8;
const CAPACITY_RETRY_MS = 1_000;

export class SpaceAssistantDisabledError extends Error {
  constructor() {
    super('The Space Assistant is off');
    this.name = 'SpaceAssistantDisabledError';
  }
}

/** The request id was used for a different Space or Workspace. */
export class DispatchConflictError extends Error {
  constructor() {
    super('This request id belongs to another dispatch');
    this.name = 'DispatchConflictError';
  }
}

export class SpaceNotFoundError extends Error {
  constructor(canvasId: string) {
    super(`Space ${canvasId} does not exist`);
    this.name = 'SpaceNotFoundError';
  }
}

/** What the router is told when the message has no words and no text selected, such as a drawn request. */
const NON_TEXT_MESSAGE =
  '(a hand-drawn or selection-only request on the canvas)';
/** Most of a selected note's words the router is shown. */
const MAX_SELECTED_TEXT = 1_500;

/**
 * The words the router decides on: what the person typed, else the text of the
 * notes they selected (a note that says "add a column to the chart" is the
 * request), else a statement that the message has no words.
 */
export function routerMessage(turn: SpaceDispatchBody['turn']): string {
  const typed = turn.content.trim();
  if (typed) return typed;
  const selected = (turn.canvasContext?.selectedNodes ?? [])
    .filter((node) => node.type === 'text' || node.type === 'note')
    .map((node) => node.content?.trim() ?? '')
    .filter(Boolean)
    .join(' / ');
  return selected
    ? `(the text of the selected notes: ${selected})`.slice(
        0,
        MAX_SELECTED_TEXT,
      )
    : NON_TEXT_MESSAGE;
}

type Decision = NonNullable<DispatchRecord['decision']>;

interface Dependencies {
  store: Pick<typeof dispatchStore, 'add' | 'update' | 'get' | 'open'>;
  readWorkers: (canvasId: string) => Promise<SpaceWorker[] | null>;
  decide: (
    record: DispatchRecord,
    workers: readonly SpaceWorker[],
    options: {
      signal: AbortSignal;
      onPhase: (phase: SpaceDispatchPhase) => void;
    },
  ) => Promise<RouterDecision>;
  deliverNewWorker: typeof deliverNewWorker;
  deliverToWorker: typeof deliverToWorker;
  now: () => number;
}

const defaultDependencies: Dependencies = {
  store: dispatchStore,
  readWorkers: readSpaceWorkers,
  decide: (record, workers, options) => {
    if (!record.routerProfileId)
      throw new RouterError('not_configured', 'No router Agent is configured');
    return routerPool.decide(
      record.canvasId,
      record.routerProfileId,
      routerMessage(record.body.turn),
      workers,
      { signal: options.signal, onPhase: options.onPhase },
    );
  },
  deliverNewWorker,
  deliverToWorker,
  now: Date.now,
};

function degradedReason(error: unknown): SpaceDispatchDegradedReason {
  return error instanceof RouterError ? error.reason : 'router_unavailable';
}

function viewOf(
  record: DispatchRecord,
  live: SpaceDispatchPhase | undefined,
): SpaceDispatchView {
  const phase: SpaceDispatchPhase =
    record.stage === 'done'
      ? 'done'
      : record.stage === 'failed'
        ? 'failed'
        : record.stage === 'decided'
          ? record.waited
            ? 'waiting'
            : 'delivering'
          : (live ?? 'queued');
  // A new worker's node is known from the decision on, so the page can swap its card in the step the node arrives.
  const decision = record.decision;
  const outcome =
    record.outcome ??
    (decision?.action === 'new_worker' && decision.nodeId && decision.threadId
      ? {
          kind: 'new_worker' as const,
          nodeId: decision.nodeId,
          threadId: decision.threadId,
          title: decision.title,
        }
      : undefined);
  return {
    requestId: record.requestId,
    canvasId: record.canvasId,
    phase,
    ...(outcome ? { outcome } : {}),
    ...(record.degraded ? { degraded: record.degraded } : {}),
    ...(record.error ? { error: record.error } : {}),
  };
}

/** Reject after `ms`, so a stuck router cannot hold a message. */
function deadline<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () =>
      reject(new RouterError('timeout', 'The router took too long'));
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    work
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', onAbort));
  });
}

export class SpaceDispatchService {
  private readonly running = new Set<string>();
  private readonly live = new Map<string, SpaceDispatchPhase>();
  private readonly listeners = new Map<
    string,
    Set<(view: SpaceDispatchView) => void>
  >();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly pumpScheduled = new Set<string>();
  private stopped = false;

  constructor(private readonly deps: Dependencies = defaultDependencies) {}

  /**
   * Accept a dispatch. The same request id answers with the dispatch it
   * already started, so a page may retry freely.
   */
  async submit(body: SpaceDispatchBody): Promise<SpaceDispatchView> {
    const settings = await getSpaceAssistantSettings();
    if (!settings.enabled) throw new SpaceAssistantDisabledError();
    const workspaceId = getWorkspaceHandle()?.workspaceId ?? '';
    const existing = await this.deps.store.get(body.requestId);
    if (existing) {
      // A retry answers with the dispatch it started; an id used elsewhere is not a retry.
      if (!this.ownedHere(existing, body.canvasId))
        throw new DispatchConflictError();
      this.kick();
      return this.view(existing);
    }
    if (!(await this.deps.readWorkers(body.canvasId)))
      throw new SpaceNotFoundError(body.canvasId);
    const { record } = await this.deps.store.add(body, {
      workspaceId,
      owner: personalOwnerKey(),
      routerProfileId: await resolveRouterProfileId(settings),
    });
    if (!this.ownedHere(record, body.canvasId))
      throw new DispatchConflictError();
    this.kick();
    return this.view(record);
  }

  /** The current view of a dispatch of this Space, or `undefined` when there is none. */
  async get(
    requestId: string,
    canvasId: string,
  ): Promise<SpaceDispatchView | undefined> {
    const record = await this.deps.store.get(requestId);
    this.kick();
    return record && this.ownedHere(record, canvasId)
      ? this.view(record)
      : undefined;
  }

  /** Be told each time the dispatch's view changes. Returns how to stop. */
  subscribe(
    requestId: string,
    listener: (view: SpaceDispatchView) => void,
  ): () => void {
    const set = this.listeners.get(requestId) ?? new Set();
    set.add(listener);
    this.listeners.set(requestId, set);
    return () => {
      set.delete(listener);
      if (set.size === 0 && this.listeners.get(requestId) === set)
        this.listeners.delete(requestId);
    };
  }

  /** Resume dispatches left open, for the Workspace this call runs in. */
  kick(): void {
    if (this.stopped) return;
    const workspaceId = getWorkspaceHandle()?.workspaceId ?? '';
    // Each sender in a Workspace has their own pump, timer and scope.
    const scope = JSON.stringify([workspaceId, personalOwnerKey()]);
    if (this.pumpScheduled.has(scope)) return;
    this.pumpScheduled.add(scope);
    queueMicrotask(() => {
      this.pumpScheduled.delete(scope);
      void this.pump(workspaceId, scope).catch((error: unknown) =>
        log.error({ error }, 'Dispatch pump failed'),
      );
    });
  }

  /** Stop starting work; what is running finishes on its own. */
  stop(): void {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  /** Whether the dispatch is of this Space, in the Workspace and for the person this call runs as. */
  private ownedHere(record: DispatchRecord, canvasId: string): boolean {
    return (
      record.canvasId === canvasId &&
      record.workspaceId === (getWorkspaceHandle()?.workspaceId ?? '') &&
      record.owner === personalOwnerKey()
    );
  }

  private view(record: DispatchRecord): SpaceDispatchView {
    return viewOf(record, this.live.get(record.requestId));
  }

  private publish(record: DispatchRecord): void {
    const view = this.view(record);
    for (const listener of this.listeners.get(record.requestId) ?? [])
      listener(view);
  }

  private setLive(record: DispatchRecord, phase: SpaceDispatchPhase): void {
    this.live.set(record.requestId, phase);
    this.publish(record);
  }

  private async pump(workspaceId: string, scope: string): Promise<void> {
    const now = this.deps.now();
    const owner = personalOwnerKey();
    let next = Infinity;
    for (const record of await this.deps.store.open()) {
      // Each runs as the person who sent it, in their Workspace.
      if (
        record.workspaceId !== workspaceId ||
        record.owner !== owner ||
        this.running.has(record.requestId)
      )
        continue;
      if (record.notBefore && record.notBefore > now) {
        next = Math.min(next, record.notBefore);
        continue;
      }
      if (this.running.size >= MAX_PARALLEL) {
        // Look again soon: a slot freed by another Workspace's work does not wake this one.
        next = Math.min(next, now + CAPACITY_RETRY_MS);
        break;
      }
      this.running.add(record.requestId);
      void this.run(record.requestId)
        .catch((error: unknown) =>
          // The record stays as it is and is picked up again; nothing is lost.
          log.error(
            { error, requestId: record.requestId },
            'Dispatch run failed',
          ),
        )
        .finally(() => {
          this.running.delete(record.requestId);
          this.live.delete(record.requestId);
          this.kick();
        });
    }
    clearTimeout(this.timers.get(scope));
    this.timers.delete(scope);
    if (next < Infinity && !this.stopped) {
      const timer = setTimeout(() => this.kick(), Math.max(0, next - now));
      timer.unref();
      this.timers.set(scope, timer);
    }
  }

  private async run(requestId: string): Promise<void> {
    let record = await this.deps.store.get(requestId);
    try {
      if (record?.stage === 'queued') record = await this.decide(record);
      if (record?.stage === 'decided') await this.deliver(record);
    } catch (error) {
      log.error({ error, requestId }, 'Dispatch failed unexpectedly');
      await this.fail(requestId, error);
    }
  }

  /** Ask the router, or fall back to the person's own Agent, and record the decision. */
  private async decide(record: DispatchRecord): Promise<DispatchRecord> {
    const workers = await this.deps.readWorkers(record.canvasId);
    if (!workers) {
      return (
        (await this.fail(
          record.requestId,
          new SpaceNotFoundError(record.canvasId),
        )) ?? record
      );
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DECIDE_DEADLINE_MS);
    let degraded: SpaceDispatchDegradedReason | undefined;
    let chosen: RouterDecision | undefined;
    try {
      chosen = await deadline(
        this.deps.decide(record, workers, {
          signal: controller.signal,
          onPhase: (phase) => this.setLive(record, phase),
        }),
        controller.signal,
      );
      if (chosen.action === 'to_worker' && !workerOf(chosen, workers)) {
        degraded = 'invalid_decision';
        chosen = undefined;
      }
    } catch (error) {
      degraded = degradedReason(error);
      log.warn(
        { requestId: record.requestId, reason: degraded },
        'Router did not decide',
      );
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
    const target = chosen ? workerOf(chosen, workers) : undefined;
    const decision: Decision = target
      ? {
          action: 'to_worker',
          workerThreadId: target.threadId,
          title: target.title,
          nodeId: null,
          threadId: null,
        }
      : newWorkerDecision(chosen?.title ?? '');
    const decided = await this.deps.store.update(record.requestId, {
      stage: 'decided',
      decision,
      ...(degraded ? { degraded } : {}),
    });
    if (decided) this.publish(decided);
    return decided ?? record;
  }

  private async deliver(record: DispatchRecord): Promise<void> {
    this.live.delete(record.requestId);
    try {
      const outcome =
        record.decision?.action === 'to_worker'
          ? await this.deps.deliverToWorker(record)
          : await this.deps.deliverNewWorker(record);
      const done = await this.deps.store.update(record.requestId, {
        stage: 'done',
        outcome,
      });
      if (done) this.publish(done);
    } catch (error) {
      if (error instanceof WorkerGoneError) {
        // The worker left the Space since the decision: start a new one.
        const next = await this.deps.store.update(record.requestId, {
          decision: newWorkerDecision(''),
          degraded: 'invalid_decision',
        });
        if (next) await this.deliver(next);
        return;
      }
      const now = this.deps.now();
      if (error instanceof DeliveryLater) {
        if (now - record.createdAt > WAIT_FOR_WORKER_MS) {
          await this.fail(record.requestId, error);
          return;
        }
        const waiting = await this.deps.store.update(record.requestId, {
          waited: true,
          notBefore: now + LATER_MS,
        });
        if (waiting) this.publish(waiting);
        return;
      }
      if (error instanceof SteerUnconfirmedError) {
        // The worker may have taken the message; sending it again could repeat it.
        await this.fail(record.requestId, error);
        return;
      }
      const attempts = record.attempts + 1;
      if (attempts >= MAX_ATTEMPTS) {
        await this.fail(record.requestId, error);
        return;
      }
      log.warn(
        { error, requestId: record.requestId, attempts },
        'Dispatch delivery failed; will retry',
      );
      await this.deps.store.update(record.requestId, {
        attempts,
        notBefore: now + Math.min(2000 * 2 ** attempts, 60_000),
      });
    }
  }

  private async fail(
    requestId: string,
    error: unknown,
  ): Promise<DispatchRecord | undefined> {
    const failed = await this.deps.store.update(requestId, {
      stage: 'failed',
      error: error instanceof Error ? error.message : String(error),
    });
    if (failed) this.publish(failed);
    return failed;
  }
}

/** The worker a `to_worker` decision refers to, or `undefined` when it names none of this Space's. */
function workerOf(
  decision: RouterDecision,
  workers: readonly SpaceWorker[],
): SpaceWorker | undefined {
  if (decision.action !== 'to_worker') return undefined;
  const index = workerIndex(decision.worker);
  return index === undefined ? undefined : workers[index];
}

function newWorkerDecision(title: string): Decision {
  return {
    action: 'new_worker',
    workerThreadId: null,
    title,
    nodeId: createId('node'),
    threadId: createId('thread'),
  };
}

export const spaceDispatchService = new SpaceDispatchService();
