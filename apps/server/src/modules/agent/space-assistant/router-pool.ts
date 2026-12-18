// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * The bounded set of Space routers.
 *
 * Each Space gets its own {@link SpaceRouter}. At most `maxLive` exist at
 * once, starting ones included; asking for one more reclaims the least
 * recently used router that has nothing queued, and a router idle for
 * `idleMs` is reclaimed too. A router holds no state the Space does not
 * already hold, so reclaiming loses nothing: the next message starts a new
 * one, which costs a few seconds.
 */

import { RouterError, SpaceRouter } from './router-session.js';
import { getLogger } from '../../../utils/logger.js';
import { getWorkspaceHandle } from '../../workspace.js';

import type { RouterConfig, RouterOptions } from './router-session.js';
import type { RouterDecision, RouterWorker } from '@huabu/shared';

const log = getLogger('space-router-pool');

export interface RouterPoolConfig extends Omit<RouterConfig, 'profileId'> {
  /** Most routers alive at once, including ones still starting. */
  maxLive: number;
  /** A router with no request for this long is reclaimed. */
  idleMs: number;
  /** After a router failed to start, messages for that Space skip it for this long. */
  startFailureBackoffMs: number;
}

export const DEFAULT_ROUTER_POOL_CONFIG: RouterPoolConfig = {
  maxLive: 3,
  idleMs: 10 * 60_000,
  turnTimeoutMs: 15_000,
  compactTimeoutMs: 90_000,
  compactAtTokens: 30_000,
  startFailureBackoffMs: 30_000,
};

interface Entry {
  router: SpaceRouter;
  profileId: string;
  lastUsed: number;
  /** Set while the router is starting. */
  ready: Promise<void> | null;
}

/**
 * What a router is kept under: a Space id means something only inside its
 * Workspace (the Space's conversations live in that Workspace's namespace), so
 * two Workspaces that hold the same Space id get their own routers.
 */
function routerKey(spaceId: string): string {
  return JSON.stringify([getWorkspaceHandle()?.workspaceId ?? '', spaceId]);
}

export class RouterPool {
  private readonly entries = new Map<string, Entry>();
  /** When a Space's router last failed to start, by key: until then it is not tried again. */
  private readonly failedUntil = new Map<string, number>();
  /** Routers being stopped, by key: a new one for the same key waits for it, as both use one thread. */
  private readonly stopping = new Map<string, Promise<void>>();
  private sweeper: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(
    private readonly config: RouterPoolConfig = DEFAULT_ROUTER_POOL_CONFIG,
  ) {}

  /**
   * Have a running router for the Space, reclaiming the least recently used
   * one when the pool is full. Throws `pool_full` when every router is busy.
   */
  async ensure(
    spaceId: string,
    profileId: string,
    onStarting?: () => void,
  ): Promise<SpaceRouter> {
    this.assertOpen();
    this.armSweeper();
    const key = routerKey(spaceId);
    // A router that just failed to start is not tried for every message: an
    // offline device would make each one wait for the failure again.
    const failedUntil = this.failedUntil.get(key);
    if (
      failedUntil !== undefined &&
      Date.now() < failedUntil &&
      !this.entries.has(key)
    )
      throw new RouterError(
        'router_unavailable',
        'The router could not start a moment ago',
      );
    // The old router's close must not land after the new one has started.
    await this.stopping.get(key);
    // Everything below is for the Workspace this call began in.
    const sameWorkspace = () => {
      this.assertOpen();
      if (routerKey(spaceId) !== key)
        throw new RouterError(
          'router_unavailable',
          'The Workspace changed while the router was being prepared',
        );
    };
    sameWorkspace();
    let entry = this.entries.get(key);
    const differs = entry !== undefined && entry.profileId !== profileId;
    // One that is still starting is judged once it has started, not before.
    if (entry && (differs || (!entry.ready && !entry.router.healthy))) {
      if (entry.ready) {
        await entry.ready.catch(() => undefined);
        sameWorkspace();
        if (this.entries.get(key) !== entry)
          return this.ensure(spaceId, profileId, onStarting);
      }
      // A router that is deciding is not closed under its message for another
      // person's Profile: it is used as it is, and replaced when it is idle.
      if (
        !entry.router.healthy ||
        (entry.profileId !== profileId && !entry.router.busy)
      ) {
        await this.evict(key);
        sameWorkspace();
        entry = undefined;
      }
    }
    if (entry) {
      entry.lastUsed = Date.now();
      if (entry.ready) onStarting?.();
      await entry.ready;
      sameWorkspace();
      return entry.router;
    }
    // Reclaiming takes a moment; look again afterwards, since others may have taken the slot.
    while (this.entries.size >= this.config.maxLive) {
      const victim = this.leastRecentlyUsedIdle();
      if (!victim)
        throw new RouterError(
          'pool_full',
          'Every router is busy and the pool is full',
        );
      await this.evict(victim);
    }
    sameWorkspace();
    const taken = this.entries.get(key);
    if (taken) {
      taken.lastUsed = Date.now();
      await taken.ready;
      sameWorkspace();
      return taken.router;
    }
    const { maxLive: _maxLive, idleMs: _idleMs, ...routerConfig } = this.config;
    const router = new SpaceRouter(spaceId, { ...routerConfig, profileId });
    const created: Entry = {
      router,
      profileId,
      lastUsed: Date.now(),
      ready: null,
    };
    created.ready = router.start().then(
      () => {
        created.ready = null;
        this.failedUntil.delete(key);
      },
      (error: unknown) => {
        // The cause is kept: an agentlet too old for the launch options says so here.
        log.warn({ error, spaceId }, 'Space router could not start');
        if (this.entries.get(key) === created) this.entries.delete(key);
        this.failedUntil.set(
          key,
          Date.now() + this.config.startFailureBackoffMs,
        );
        throw error instanceof RouterError
          ? error
          : new RouterError(
              'router_unavailable',
              error instanceof Error ? error.message : String(error),
            );
      },
    );
    this.entries.set(key, created);
    onStarting?.();
    await created.ready;
    sameWorkspace();
    return router;
  }

  /** Route one message, starting the Space's router first when needed. */
  async decide(
    spaceId: string,
    profileId: string,
    message: string,
    workers: readonly RouterWorker[],
    options: RouterOptions,
  ): Promise<RouterDecision> {
    const key = routerKey(spaceId);
    const router = await this.ensure(spaceId, profileId, () =>
      options.onPhase?.('starting'),
    );
    const entry = this.entries.get(key);
    try {
      return await router.decide(message, workers, options);
    } finally {
      if (entry) entry.lastUsed = Date.now();
      // A failed turn leaves the session unusable; replace it for the next message.
      if (!router.healthy && this.entries.get(key)?.router === router)
        void this.evict(key);
    }
  }

  /** Stop one router, by the key it is kept under. */
  private async evict(key: string): Promise<void> {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    // A pending Profile lookup can still create a reserved session. Close it
    // only after startup settles, even when shutdown overtakes preheat.
    const stopped = (async () => {
      await entry.ready?.catch(() => undefined);
      await entry.router.stop();
    })();
    this.stopping.set(key, stopped);
    try {
      await stopped;
    } finally {
      if (this.stopping.get(key) === stopped) this.stopping.delete(key);
    }
  }

  private assertOpen(): void {
    if (this.closed)
      throw new RouterError('router_unavailable', 'Router pool is closed');
  }

  async stopAll(): Promise<void> {
    this.closed = true;
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = undefined;
    await Promise.all([
      ...this.stopping.values(),
      ...[...this.entries.keys()].map((id) => this.evict(id)),
    ]);
  }

  /** Oldest router that is neither starting nor busy. */
  private leastRecentlyUsedIdle(): string | null {
    let oldest: string | null = null;
    let oldestAt = Infinity;
    for (const [key, entry] of this.entries) {
      if (entry.ready || entry.router.busy) continue;
      if (entry.lastUsed < oldestAt) {
        oldest = key;
        oldestAt = entry.lastUsed;
      }
    }
    return oldest;
  }

  private armSweeper(): void {
    if (this.sweeper) return;
    this.sweeper = setInterval(
      () => {
        for (const [key, entry] of this.entries) {
          if (entry.ready || entry.router.busy) continue;
          if (Date.now() - entry.lastUsed < this.config.idleMs) continue;
          void this.evict(key).catch((error: unknown) =>
            log.warn({ error, key }, 'Idle router could not be stopped'),
          );
        }
      },
      Math.max(1000, Math.floor(this.config.idleMs / 4)),
    );
    this.sweeper.unref();
  }
}

export const routerPool = new RouterPool();
