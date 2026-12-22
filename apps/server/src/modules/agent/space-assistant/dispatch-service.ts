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
 * A router timeout fails the dispatch before a decision is made. Other
 * routing failures fall back to a new worker on the person's own Agent.
 *
 * Work for one Workspace runs inside that Workspace's scope; a dispatch left
 * open by a restart is picked up when its Workspace next calls in (or at once
 * in local mode).
 */

import { createId } from '@huabu/shared';

import {
  deliverNewWorker,
  deliverToWorker,
  inboxState,
  NotDeliveredError,
  WorkerGoneError,
} from './dispatch-delivery.js';
import { dispatchStore } from './dispatch-store.js';
import { routerImages, type RouterImage } from './router-images.js';
import { DEFAULT_ROUTER_POOL_CONFIG, routerPool } from './router-pool.js';
import { MAX_WORKERS_SHOWN, workerIndex } from './router-prompt.js';
import { RouterError, type RouterOptions } from './router-session.js';
import {
  getSpaceAssistantSettings,
  resolveRouterProfileId,
} from './settings.js';
import { readSpaceWorkers } from './worker-table.js';
import { getLogger } from '../../../utils/logger.js';
import { withCanvasMutexes } from '../../canvas/write-coordinator.js';
import {
  callerAccess,
  personalOwnerKey,
} from '../../identity/personal-settings.js';
import {
  acquireWorkspaceOperationLease,
  getWorkspaceHandle,
} from '../../workspace.js';

import type { DispatchKey, DispatchRecord } from './dispatch-store.js';
import type { SpaceWorker } from './worker-table.js';
import type {
  RouterDecision,
  SpaceDispatchBody,
  SpaceDispatchDegradedReason,
  SpaceDispatchOutcome,
  SpaceDispatchPhase,
  SpaceDispatchView,
} from '@huabu/shared';

const log = getLogger('space-dispatch');

/** A place in the line of one Space's decisions. */
interface DecisionSlot {
  wait: Promise<void>;
  release: () => void;
}

/** Time to reach the decision turn, including startup or compaction. */
const ROUTER_READY_LIMIT_MS = 120_000;
/** Failed deliveries tried before the dispatch is reported failed. */
const MAX_ATTEMPTS = 5;
/** How long a message holds back for an earlier one to the same worker; past it, it goes on. */
const WAIT_FOR_EARLIER_MS = 15 * 60_000;
const LATER_MS = 2_000;
const MAX_PARALLEL = 8;
const PUMP_RECHECK_MS = 1_000;
/** How often a dispatch of a Workspace that is not active is looked for. */
const INACTIVE_RETRY_MS = 30_000;
/** How soon a queue that could not be read is read again. */
const PUMP_RETRY_MS = 5_000;

export class SpaceAssistantDisabledError extends Error {
  constructor() {
    super('The Space Assistant is off');
    this.name = 'SpaceAssistantDisabledError';
  }
}

/** The request id was used for a different Space or Workspace. */
export class DispatchConflictError extends Error {
  constructor(message = 'This request id belongs to another dispatch') {
    super(message);
    this.name = 'DispatchConflictError';
  }
}

/** The sender no longer has write access to the Space the dispatch is for. */
export class SpaceAccessLostError extends Error {
  constructor() {
    super('You no longer have write access to this Space');
    this.name = 'SpaceAccessLostError';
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
 * The words the router decides on: what the person typed, else the comments
 * they wrote on passages, else the text of the notes they selected (a note that
 * says "add a column to the chart" is the request), else a statement that the
 * message has no words.
 */
export function routerMessage(turn: SpaceDispatchBody['turn']): string {
  const typed = turn.content.trim();
  if (typed) return typed;
  const comments = (turn.quotedComments ?? [])
    .map((item) => item.comment.trim())
    .filter(Boolean)
    .join(' / ');
  if (comments) return comments.slice(0, MAX_SELECTED_TEXT);
  const selectionText = turn.selectionText?.trim();
  if (selectionText)
    return `(the text of the selected notes: ${selectionText})`.slice(
      0,
      MAX_SELECTED_TEXT,
    );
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

/** The in-memory identity of a dispatch: the request id is the page's choice, unique only in its Space. */
const idOf = (key: DispatchKey): string =>
  JSON.stringify([key.workspaceId, key.canvasId, key.requestId]);

type Decision = NonNullable<DispatchRecord['decision']>;
type RoutingResult = {
  decision: Decision;
  degraded?: SpaceDispatchDegradedReason;
};

interface Dependencies {
  store: Pick<typeof dispatchStore, 'add' | 'update' | 'get' | 'open'>;
  readWorkers: typeof readSpaceWorkers;
  /** Whether the sender may write to the Space now, not when they sent the message. */
  canWrite: (canvasId: string) => Promise<boolean>;
  decide: (
    record: DispatchRecord,
    workers: readonly SpaceWorker[],
    options: RouterOptions,
  ) => Promise<RouterDecision>;
  deliverNewWorker: typeof deliverNewWorker;
  deliverToWorker: typeof deliverToWorker;
  now: () => number;
}

const defaultDependencies: Dependencies = {
  store: dispatchStore,
  readWorkers: readSpaceWorkers,
  canWrite: async (canvasId) => {
    const access = callerAccess();
    // No access object: local mode, the machine credential, or startup work are unrestricted.
    return access ? access.can('write', { type: 'space', id: canvasId }) : true;
  },
  decide: (record, workers, options) => {
    if (!record.routerProfileId)
      throw new RouterError('not_configured', 'No router Agent is configured');
    return routerPool.decide(
      record.canvasId,
      record.routerProfileId,
      routerMessage(record.body.turn),
      workers,
      options,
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
    (record.stage === 'done' ? record.outcome : undefined) ??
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

/** Stop waiting at the deadline even if the router ignores cancellation. */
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
  /** Pauses before a run that failed outright may start again. */
  private readonly backoffs = new Set<NodeJS.Timeout>();
  /** Scopes that had open dispatches when last looked at, so one that is switched away from is watched until it is back. */
  private readonly watching = new Set<string>();
  /** The tail of each Space's decisions, so they run in order. */
  private readonly deciding = new Map<string, Promise<unknown>>();
  /** Poll an admitted message without rewriting the ledger while its Inbox is paused. */
  private readonly receiptChecks = new Map<string, number>();
  private stopped = false;

  constructor(private readonly deps: Dependencies = defaultDependencies) {}

  /**
   * Accept a dispatch. The same request id answers with the dispatch it
   * already started, so a page may retry freely.
   */
  async submit({
    workspaceId,
    ...body
  }: SpaceDispatchBody): Promise<SpaceDispatchView> {
    // The Workspace this message is sent in and held still from before the
    // first await: a switch while the settings are read must not queue it in
    // another Workspace, or queue it and then refuse it as someone else's.
    const lease = acquireWorkspaceOperationLease();
    try {
      if (workspaceId !== getWorkspaceHandle()?.workspaceId)
        throw new DispatchConflictError(
          'The Workspace changed before submission',
        );
      const settings = await getSpaceAssistantSettings();
      if (!settings.enabled) throw new SpaceAssistantDisabledError();
      const existing = await this.deps.store.get({ ...body, workspaceId });
      if (existing) {
        // A retry answers with the dispatch it started; an id used elsewhere is not a retry.
        if (!this.ownedHere(existing, body.canvasId))
          throw new DispatchConflictError();
        this.kick();
        return this.view(existing);
      }
      if (!(await this.deps.readWorkers(body.canvasId)))
        throw new SpaceNotFoundError(body.canvasId);
      const routerProfileId = await resolveRouterProfileId(settings);
      // Taken with the Space's Canvas mutex, which the artifact sweep holds from
      // its last read of the queue to the removal of a file: the message is in
      // the queue before that read or after the removal, never between.
      const { record } = await withCanvasMutexes([body.canvasId], () =>
        this.deps.store.add(body, {
          workspaceId,
          owner: personalOwnerKey(),
          routerProfileId,
        }),
      );
      if (!this.ownedHere(record, body.canvasId))
        throw new DispatchConflictError();
      this.kick();
      return this.view(record);
    } finally {
      lease.release();
    }
  }

  /** The current view of a dispatch of this Space, or `undefined` when there is none. */
  async get(key: DispatchKey): Promise<SpaceDispatchView | undefined> {
    if (key.workspaceId !== getWorkspaceHandle()?.workspaceId) return undefined;
    const record = await this.deps.store.get(key);
    if (!record || !this.ownedHere(record, key.canvasId)) return undefined;
    this.kick();
    return this.view(record);
  }

  /** Be told each time the dispatch's view changes. Returns how to stop. */
  subscribe(
    key: DispatchKey,
    listener: (view: SpaceDispatchView) => void,
  ): () => void {
    const id = idOf(key);
    const set = this.listeners.get(id) ?? new Set();
    set.add(listener);
    this.listeners.set(id, set);
    return () => {
      set.delete(listener);
      if (set.size === 0 && this.listeners.get(id) === set)
        this.listeners.delete(id);
    };
  }

  /** Resume dispatches left open, for the Workspace this call runs in. */
  kick(): void {
    this.kickFor(getWorkspaceHandle()?.workspaceId ?? '');
  }

  /** Resume the dispatches of one Workspace, whichever Workspace is active when this is called. */
  private kickFor(workspaceId: string): void {
    if (this.stopped) return;
    // Each sender in a Workspace has their own pump, timer and scope.
    const scope = JSON.stringify([workspaceId, personalOwnerKey()]);
    if (this.pumpScheduled.has(scope)) return;
    this.pumpScheduled.add(scope);
    queueMicrotask(() => {
      this.pumpScheduled.delete(scope);
      void this.pump(workspaceId, scope).catch((error: unknown) => {
        // A queue that could not be read is read again shortly; nothing it
        // holds is lost, and it must not wait for the next message to be looked at.
        log.error({ error }, 'Dispatch pump failed');
        this.retryPumpLater(workspaceId, scope);
      });
    });
  }

  /** A dispatch's run is over: it may be started again, and its Workspace is looked at. */
  private release(record: DispatchRecord): void {
    this.running.delete(idOf(record));
    this.kickFor(record.workspaceId);
  }

  /** Look again at a Workspace's queue after a pause, once, unless a look is already planned. */
  private retryPumpLater(workspaceId: string, scope: string): void {
    if (this.stopped || this.timers.has(scope)) return;
    const timer = setTimeout(() => {
      this.timers.delete(scope);
      this.kickFor(workspaceId);
    }, PUMP_RETRY_MS);
    timer.unref();
    this.timers.set(scope, timer);
  }

  /** Stop starting work; what is running finishes on its own. */
  stop(): void {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    for (const timer of this.backoffs) clearTimeout(timer);
    this.backoffs.clear();
    this.timers.clear();
    this.receiptChecks.clear();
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
    return viewOf(record, this.live.get(idOf(record)));
  }

  private publish(record: DispatchRecord): void {
    const view = this.view(record);
    for (const listener of this.listeners.get(idOf(record)) ?? [])
      listener(view);
  }

  private setLive(record: DispatchRecord, phase: SpaceDispatchPhase): void {
    this.live.set(idOf(record), phase);
    this.publish(record);
  }

  private async pump(workspaceId: string, scope: string): Promise<void> {
    // No Workspace is open (a Server just started and not yet pointed at one): no queue to read.
    if (!getWorkspaceHandle()) return;
    const now = this.deps.now();
    const owner = personalOwnerKey();
    let next = Infinity;
    // A Workspace that is not the active one does its work when it is again:
    // the queue is read for the open Workspace only, so a scope that had work
    // is looked at now and then, and nothing runs against another.
    const inactive = workspaceId !== (getWorkspaceHandle()?.workspaceId ?? '');
    if (inactive) {
      if (this.watching.has(scope)) next = now + INACTIVE_RETRY_MS;
    }
    const open = inactive ? [] : await this.deps.store.open();
    if (!inactive) {
      if (open.some((r) => r.workspaceId === workspaceId && r.owner === owner))
        this.watching.add(scope);
      else this.watching.delete(scope);
    }
    for (const [index, record] of open.entries()) {
      // Each runs as the person who sent it, in their Workspace.
      if (
        record.workspaceId !== workspaceId ||
        record.owner !== owner ||
        this.running.has(idOf(record))
      )
        continue;
      const due = Math.max(
        record.notBefore ?? 0,
        this.receiptChecks.get(idOf(record)) ?? 0,
      );
      if (due > now) {
        next = Math.min(next, due);
        continue;
      }
      this.receiptChecks.delete(idOf(record));
      // Messages for one worker reach it in the order they were sent.
      if (blockedByEarlier(record, open.slice(0, index), now)) {
        // Look again soon: the earlier message may belong to someone else's pump.
        next = Math.min(next, now + LATER_MS);
        if (!record.waited) {
          const waiting = await this.deps.store.update(record, {
            waited: true,
          });
          if (waiting) this.publish(waiting);
        }
        continue;
      }
      if (this.running.size >= MAX_PARALLEL) {
        // Look again soon: a slot freed by another Workspace's work does not wake this one.
        next = Math.min(next, now + PUMP_RECHECK_MS);
        break;
      }
      this.running.add(idOf(record));
      let failed = false;
      void this.run(
        record,
        record.stage === 'queued' ? this.reserveDecision(record) : undefined,
      )
        .catch((error: unknown) => {
          // The record stays as it is and is picked up again; nothing is lost.
          failed = true;
          log.error(
            { error, requestId: record.requestId },
            'Dispatch run failed',
          );
        })
        .finally(() => {
          this.live.delete(idOf(record));
          if (!failed) return this.release(record);
          // A run that could not even record its failure is tried again after a
          // pause, kept running meanwhile so no other pump starts it: restarting
          // it at once would loop on a store that is failing.
          const timer = setTimeout(() => {
            this.backoffs.delete(timer);
            this.release(record);
          }, PUMP_RETRY_MS);
          timer.unref();
          this.backoffs.add(timer);
        });
    }
    clearTimeout(this.timers.get(scope));
    this.timers.delete(scope);
    if (next < Infinity && !this.stopped) {
      // For the Workspace this pump is for, not whichever one is active then.
      const timer = setTimeout(
        () => {
          // A fired timer must not block a retry if the pump fails before it clears it.
          this.timers.delete(scope);
          this.kickFor(workspaceId);
        },
        Math.max(0, next - now),
      );
      timer.unref();
      this.timers.set(scope, timer);
    }
  }

  private async run(
    started: DispatchRecord,
    slot?: DecisionSlot,
  ): Promise<void> {
    try {
      await this.runWithin(started, slot);
    } finally {
      // Whatever became of it, the next decision of the Space may go.
      slot?.release();
    }
  }

  private async runWithin(
    started: DispatchRecord,
    slot?: DecisionSlot,
  ): Promise<void> {
    const { requestId } = started;
    let record = await this.deps.store.get(started);
    if (!record) return;
    try {
      if (record.stage === 'queued') {
        // Waiting for the router can take minutes and touches nothing of the
        // Workspace: it is held still only for the steps that read or write it.
        await slot?.wait;
        const current: DispatchRecord = record;
        const read = await this.inWorkspace(current, async () => {
          // The sender may have lost the Space since they sent it: nothing is done for them then.
          if (!(await this.deps.canWrite(current.canvasId)))
            return { failed: new SpaceAccessLostError() };
          const snapshot = await this.deps.readWorkers(current.canvasId);
          if (!snapshot)
            return { failed: new SpaceNotFoundError(current.canvasId) };
          const workers = await this.workersFor(current, snapshot.workers);
          if (
            !current.routerProfileId ||
            current.body.turn.inputKind !== 'ink-intent'
          )
            return { workers };
          try {
            return {
              workers,
              images: await routerImages(current, snapshot.nodes),
            };
          } catch (error) {
            log.warn(
              { requestId: current.requestId, error },
              'Router could not prepare the selected Ink',
            );
            return {
              fallback: {
                decision: newWorkerDecision(''),
                degraded: 'router_unavailable' as const,
              },
            };
          }
        });
        if (!read) return;
        if (read.failed) return void (await this.fail(record, read.failed));
        const asked =
          read.fallback ??
          (await this.askRouter(current, read.workers, read.images));
        if (!asked) {
          await this.fail(
            current,
            new Error('Space Assistant timed out. Please send again.'),
          );
          return;
        }
        const decided = await this.inWorkspace(current, () =>
          this.recordDecision(current, asked),
        );
        // The Workspace was switched while the router worked: it decides again when it is back.
        if (!decided) return;
        record = decided;
        // The next decision of the Space may see what this one chose.
        slot?.release();
      }
      if (record.stage === 'decided') {
        const current: DispatchRecord = record;
        await this.inWorkspace(current, async () => {
          if (!(await this.deps.canWrite(current.canvasId)))
            return void (await this.fail(current, new SpaceAccessLostError()));
          if (!current.outcome && (await this.waitsForEarlier(current))) return;
          await this.deliver(current);
        });
      }
    } catch (error) {
      log.error({ error, requestId }, 'Dispatch failed unexpectedly');
      await this.fail(record, error);
    }
  }

  /**
   * Run a step that reads or writes the Workspace the dispatch was sent in, with
   * that Workspace held still, so a switch cannot send it to another one.
   * Returns nothing, and runs nothing, when that Workspace is not the active
   * one: the dispatch looks again shortly.
   */
  private async inWorkspace<T>(
    record: DispatchRecord,
    step: () => Promise<T>,
  ): Promise<T | undefined> {
    let lease: ReturnType<typeof acquireWorkspaceOperationLease>;
    try {
      if (record.workspaceId !== (getWorkspaceHandle()?.workspaceId ?? ''))
        throw new Error('Not the active Workspace');
      lease = acquireWorkspaceOperationLease();
    } catch {
      // Look again shortly; not at once, or the pump would spin on it.
      await this.deps.store.update(record, {
        notBefore: this.deps.now() + LATER_MS,
      });
      return undefined;
    }
    try {
      return await step();
    } finally {
      lease.release();
    }
  }

  /**
   * Take a place in the line of decisions of one Space, in the order the pump
   * reaches the dispatches (their order in the queue). Decisions are made one at
   * a time in that order, whatever each dispatch's own preparation costs: the
   * second message must see the worker the first one just chose.
   */
  private reserveDecision(record: DispatchRecord): DecisionSlot {
    const key = JSON.stringify([record.workspaceId, record.canvasId]);
    const before: Promise<unknown> =
      this.deciding.get(key) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = before.then(() => done);
    this.deciding.set(key, tail);
    void tail.then(() => {
      if (this.deciding.get(key) === tail) this.deciding.delete(key);
    });
    return { wait: before.then(() => undefined), release };
  }

  /** New workers earlier dispatches decided on and have not made yet: they are workers already. */
  private async pendingWorkers(record: DispatchRecord): Promise<SpaceWorker[]> {
    return (await this.deps.store.open()).flatMap((other) =>
      other.workspaceId === record.workspaceId &&
      other.canvasId === record.canvasId &&
      idOf(other) !== idOf(record) &&
      other.stage === 'decided' &&
      other.decision?.action === 'new_worker' &&
      other.decision.nodeId &&
      other.decision.threadId
        ? [
            {
              nodeId: other.decision.nodeId,
              threadId: other.decision.threadId,
              title: other.decision.title || 'Agent',
              status: 'running' as const,
            },
          ]
        : [],
    );
  }

  /** Include workers reserved by earlier decisions but not yet on the canvas. */
  private async workersFor(
    record: DispatchRecord,
    existing: SpaceWorker[],
  ): Promise<SpaceWorker[]> {
    return [
      ...existing,
      ...(await this.pendingWorkers(record)).filter(
        (pending) => !existing.some((w) => w.threadId === pending.threadId),
      ),
    ].slice(-MAX_WORKERS_SHOWN);
  }

  /** Only a timeout leaves the dispatch without a decision. */
  private async askRouter(
    record: DispatchRecord,
    workers: readonly SpaceWorker[],
    images?: RouterImage[],
  ): Promise<RoutingResult | undefined> {
    const controller = new AbortController();
    const abort = () => controller.abort();
    let timer = setTimeout(abort, ROUTER_READY_LIMIT_MS);
    let thinking = false;
    let degraded: SpaceDispatchDegradedReason | undefined;
    let chosen: RouterDecision | undefined;
    try {
      chosen = await deadline(
        this.deps.decide(record, workers, {
          images,
          signal: controller.signal,
          onPhase: (phase) => {
            if (controller.signal.aborted) return;
            if (phase === 'thinking' && !thinking) {
              thinking = true;
              clearTimeout(timer);
              timer = setTimeout(
                abort,
                DEFAULT_ROUTER_POOL_CONFIG.turnTimeoutMs,
              );
            }
            this.setLive(record, phase);
          },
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
      if (degraded === 'timeout') return undefined;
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
          nodeId: target.nodeId,
          threadId: null,
        }
      : newWorkerDecision(chosen?.title ?? '');
    return { decision, degraded };
  }

  private async recordDecision(
    record: DispatchRecord,
    asked: RoutingResult,
  ): Promise<DispatchRecord> {
    const decided = await this.deps.store.update(record, {
      stage: 'decided',
      decision: asked.decision,
      ...(asked.degraded ? { degraded: asked.degraded } : {}),
    });
    if (decided) this.publish(decided);
    return decided ?? record;
  }

  private async deliver(record: DispatchRecord): Promise<void> {
    this.live.delete(idOf(record));
    try {
      if (record.outcome) {
        const state = await inboxState(
          record.canvasId,
          record.outcome.threadId,
          record.requestId,
        );
        if (!state) throw new NotDeliveredError(record.outcome.threadId);
        if (state.pending) {
          this.receiptChecks.set(
            idOf(record),
            this.deps.now() + PUMP_RECHECK_MS,
          );
          return;
        }
        await this.settle(
          record,
          state.unconfirmed
            ? { ...record.outcome, unconfirmed: true }
            : record.outcome,
        );
        return;
      }
      const { pending, ...outcome } =
        record.decision?.action === 'to_worker'
          ? await this.deps.deliverToWorker(record)
          : await this.deps.deliverNewWorker(record);
      if (pending) {
        // Release the Workspace lease and pump slot while the Inbox waits or starts the worker.
        const admitted = await this.deps.store.update(record, {
          outcome,
          waited: outcome.delivery === 'next_turn',
        });
        if (admitted && admitted.waited !== !!record.waited)
          this.publish(admitted);
        return;
      }
      await this.settle(record, outcome);
    } catch (error) {
      await this.deliveryFailed(record, error);
    }
  }

  /** Whether an earlier message for the same worker is still to be delivered; if so, look again shortly. */
  private async waitsForEarlier(record: DispatchRecord): Promise<boolean> {
    const open = await this.deps.store.open();
    const index = open.findIndex((o) => idOf(o) === idOf(record));
    if (
      !blockedByEarlier(
        record,
        open.slice(0, Math.max(index, 0)),
        this.deps.now(),
      )
    )
      return false;
    // Held behind another message, and says so while it is.
    const waiting = await this.deps.store.update(record, {
      waited: true,
      notBefore: this.deps.now() + LATER_MS,
    });
    if (waiting) this.publish(waiting);
    return true;
  }

  /** Record that the dispatch is done; a store that fails once is tried again before the delivery is repeated. */
  private async settle(
    record: DispatchRecord,
    outcome: SpaceDispatchOutcome,
  ): Promise<void> {
    let failure: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const done = await this.deps.store.update(record, {
          stage: 'done',
          outcome,
        });
        if (done) this.publish(done);
        return;
      } catch (error) {
        failure = error;
      }
    }
    throw failure;
  }

  private async deliveryFailed(
    record: DispatchRecord,
    error: unknown,
  ): Promise<void> {
    const { requestId } = record;
    if (
      error instanceof WorkerGoneError &&
      record.decision?.action === 'to_worker'
    ) {
      // The worker left the Space, or cannot take this message: start a new one.
      await this.startNewInstead(record, 'worker_unavailable');
      return;
    }
    const now = this.deps.now();
    if (error instanceof NotDeliveredError) {
      // The worker's Inbox gave the message up (removed, cancelled or failed); sending it again would not change that.
      await this.fail(record, error);
      return;
    }
    const attempts = record.attempts + 1;
    if (attempts >= MAX_ATTEMPTS) {
      await this.fail(record, error);
      return;
    }
    log.warn(
      { error, requestId, attempts },
      'Dispatch delivery failed; will retry',
    );
    await this.deps.store.update(record, {
      attempts,
      notBefore: now + Math.min(2000 * 2 ** attempts, 60_000),
    });
  }

  /** Give up on the chosen worker and start a new one for the message, saying why. */
  private async startNewInstead(
    record: DispatchRecord,
    reason: SpaceDispatchDegradedReason,
  ): Promise<void> {
    const next = await this.deps.store.update(record, {
      decision: newWorkerDecision(''),
      degraded: reason,
      waited: false,
    });
    if (next) {
      this.publish(next);
      await this.deliver(next);
    }
  }

  private async fail(
    record: DispatchRecord,
    error: unknown,
  ): Promise<DispatchRecord | undefined> {
    const failed = await this.deps.store.update(record, {
      stage: 'failed',
      error: error instanceof Error ? error.message : String(error),
    });
    if (failed) this.publish(failed);
    return failed;
  }
}

/** The thread a decided dispatch delivers to: the worker, or the one it will create. */
function targetThread(record: DispatchRecord): string | null {
  return record.decision?.workerThreadId ?? record.decision?.threadId ?? null;
}

/** Whether an earlier dispatch of the Space is still to be delivered to the thread this one targets. */
function blockedByEarlier(
  record: DispatchRecord,
  earlier: readonly DispatchRecord[],
  now: number,
): boolean {
  const target = targetThread(record);
  return (
    record.stage === 'decided' &&
    !record.outcome &&
    // Not for ever: one that waited this long is let through.
    now - record.createdAt <= WAIT_FOR_EARLIER_MS &&
    target !== null &&
    earlier.some(
      (other) =>
        other.workspaceId === record.workspaceId &&
        other.canvasId === record.canvasId &&
        other.stage === 'decided' &&
        !other.outcome &&
        targetThread(other) === target,
    )
  );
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
