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

import type { RouterConfig, RouterPhase } from './router-session.js';
import type { RouterDecision, RouterWorker } from '@huabu/shared';

const log = getLogger('space-router-pool');

export interface RouterPoolConfig extends Omit<RouterConfig, 'profileId'> {
  /** Most routers alive at once, including ones still starting. */
  maxLive: number;
  /** A router with no request for this long is reclaimed. */
  idleMs: number;
}

export const DEFAULT_ROUTER_POOL_CONFIG: RouterPoolConfig = {
  maxLive: 3,
  idleMs: 10 * 60_000,
  turnTimeoutMs: 15_000,
  compactAtTokens: 30_000,
};

interface Entry {
  router: SpaceRouter;
  profileId: string;
  lastUsed: number;
  /** Set while the router is starting. */
  ready: Promise<void> | null;
}

export class RouterPool {
  private readonly entries = new Map<string, Entry>();
  private sweeper: NodeJS.Timeout | undefined;

  constructor(private config: RouterPoolConfig = DEFAULT_ROUTER_POOL_CONFIG) {}

  /** Change the limits; a lower limit reclaims idle routers now. */
  async configure(config: RouterPoolConfig): Promise<void> {
    this.config = config;
    while (this.entries.size > config.maxLive) {
      const victim = this.leastRecentlyUsedIdle();
      if (!victim) break;
      await this.evict(victim);
    }
  }

  /** Whether the Space's router is running or starting. */
  has(spaceId: string): boolean {
    return this.entries.has(spaceId);
  }

  /**
   * Have a running router for the Space, reclaiming the least recently used
   * one when the pool is full. Throws `pool_full` when every router is busy.
   */
  async ensure(
    spaceId: string,
    profileId: string,
    onStarting?: () => void,
  ): Promise<SpaceRouter> {
    this.armSweeper();
    let entry = this.entries.get(spaceId);
    if (entry && (entry.profileId !== profileId || !entry.router.healthy)) {
      if (!entry.ready) {
        await this.evict(spaceId);
        entry = undefined;
      }
    }
    if (entry) {
      entry.lastUsed = Date.now();
      if (entry.ready) onStarting?.();
      await entry.ready;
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
    const taken = this.entries.get(spaceId);
    if (taken) {
      taken.lastUsed = Date.now();
      await taken.ready;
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
      },
      (error: unknown) => {
        if (this.entries.get(spaceId) === created) this.entries.delete(spaceId);
        throw error instanceof RouterError
          ? error
          : new RouterError(
              'router_unavailable',
              error instanceof Error ? error.message : String(error),
            );
      },
    );
    this.entries.set(spaceId, created);
    onStarting?.();
    await created.ready;
    return router;
  }

  /** Route one message, starting the Space's router first when needed. */
  async decide(
    spaceId: string,
    profileId: string,
    message: string,
    workers: readonly RouterWorker[],
    options: {
      signal: AbortSignal;
      onPhase?: (phase: RouterPhase | 'starting') => void;
    },
  ): Promise<RouterDecision> {
    const router = await this.ensure(spaceId, profileId, () =>
      options.onPhase?.('starting'),
    );
    const entry = this.entries.get(spaceId);
    try {
      return await router.decide(message, workers, options);
    } finally {
      if (entry) entry.lastUsed = Date.now();
      // A failed turn leaves the session unusable; replace it for the next message.
      if (!router.healthy && this.entries.get(spaceId)?.router === router)
        void this.evict(spaceId);
    }
  }

  /** Stop one Space's router. */
  async evict(spaceId: string): Promise<void> {
    const entry = this.entries.get(spaceId);
    if (!entry) return;
    this.entries.delete(spaceId);
    await entry.router.stop();
  }

  async stopAll(): Promise<void> {
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = undefined;
    await Promise.all([...this.entries.keys()].map((id) => this.evict(id)));
  }

  /** Oldest router that is neither starting nor busy. */
  private leastRecentlyUsedIdle(): string | null {
    let oldest: string | null = null;
    let oldestAt = Infinity;
    for (const [spaceId, entry] of this.entries) {
      if (entry.ready || entry.router.busy) continue;
      if (entry.lastUsed < oldestAt) {
        oldest = spaceId;
        oldestAt = entry.lastUsed;
      }
    }
    return oldest;
  }

  private armSweeper(): void {
    if (this.sweeper) return;
    this.sweeper = setInterval(
      () => {
        for (const [spaceId, entry] of this.entries) {
          if (entry.ready || entry.router.busy) continue;
          if (Date.now() - entry.lastUsed < this.config.idleMs) continue;
          void this.evict(spaceId).catch((error: unknown) =>
            log.warn({ error, spaceId }, 'Idle router could not be stopped'),
          );
        }
      },
      Math.max(1000, Math.floor(this.config.idleMs / 4)),
    );
    this.sweeper.unref();
  }
}

export const routerPool = new RouterPool();
