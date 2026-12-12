// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { afterEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  instances: [] as Array<{
    spaceId: string;
    profileId: string;
    busy: boolean;
    healthy: boolean;
    stopped: boolean;
    startFails: boolean;
    release: (() => void) | null;
  }>,
  nextStartFails: false,
}));

vi.mock('./router-session.js', () => {
  class RouterError extends Error {
    constructor(
      readonly reason: string,
      message: string,
    ) {
      super(message);
    }
  }
  class SpaceRouter {
    busy = false;
    healthy = true;
    stopped = false;
    release: (() => void) | null = null;
    startFails = fake.nextStartFails;
    constructor(
      readonly spaceId: string,
      config: { profileId: string },
    ) {
      this.profileId = config.profileId;
      fake.instances.push(this);
    }
    profileId: string;
    async start() {
      if (this.startFails) throw new Error('cannot start');
    }
    async stop() {
      this.stopped = true;
      this.healthy = false;
    }
    async decide() {
      this.busy = true;
      await new Promise<void>((resolve) => {
        this.release = resolve;
      });
      this.busy = false;
      return { spaceId: this.spaceId, action: 'new_worker' };
    }
  }
  return { RouterError, SpaceRouter };
});

import { RouterPool } from './router-pool.js';

const config = {
  maxLive: 2,
  idleMs: 60_000,
  turnTimeoutMs: 1000,
  compactAtTokens: 1000,
};
const pools: RouterPool[] = [];
const newPool = (overrides = {}) => {
  const pool = new RouterPool({ ...config, ...overrides });
  pools.push(pool);
  return pool;
};
const options = { signal: new AbortController().signal };

afterEach(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.stopAll()));
  fake.instances.length = 0;
  fake.nextStartFails = false;
});

describe('RouterPool', () => {
  it('keeps one router per Space', async () => {
    const pool = newPool();
    const a = await pool.ensure('a', 'claude');
    expect(await pool.ensure('a', 'claude')).toBe(a);
    expect(fake.instances).toHaveLength(1);
  });

  it('reclaims the least recently used router when full', async () => {
    const pool = newPool();
    await pool.ensure('a', 'claude');
    await new Promise((resolve) => setTimeout(resolve, 5));
    await pool.ensure('b', 'claude');
    await new Promise((resolve) => setTimeout(resolve, 5));
    await pool.ensure('a', 'claude'); // a is now the more recent
    await pool.ensure('c', 'claude');
    expect(pool.has('a')).toBe(true);
    expect(pool.has('b')).toBe(false);
    expect(pool.has('c')).toBe(true);
    expect(fake.instances.find((i) => i.spaceId === 'b')?.stopped).toBe(true);
  });

  it('never reclaims a router that is busy', async () => {
    const pool = newPool({ maxLive: 1 });
    const working = pool.decide('a', 'claude', 'x', [], options);
    await vi.waitFor(() => expect(fake.instances[0]?.busy).toBe(true));
    await expect(pool.ensure('b', 'claude')).rejects.toMatchObject({
      reason: 'pool_full',
    });
    expect(pool.has('a')).toBe(true);
    fake.instances[0]?.release?.();
    await working;
    await pool.ensure('b', 'claude');
    expect(pool.has('a')).toBe(false);
  });

  it('starts a replacement when the Profile changes', async () => {
    const pool = newPool();
    await pool.ensure('a', 'claude');
    await pool.ensure('a', 'other');
    expect(fake.instances).toHaveLength(2);
    expect(fake.instances[0]?.stopped).toBe(true);
    expect(fake.instances[1]?.profileId).toBe('other');
  });

  it('replaces a router that became unhealthy', async () => {
    const pool = newPool();
    await pool.ensure('a', 'claude');
    const first = fake.instances[0];
    if (first) first.healthy = false;
    await pool.ensure('a', 'claude');
    expect(fake.instances).toHaveLength(2);
    expect(first?.stopped).toBe(true);
  });

  it('forgets a router that failed to start, as the reason the caller sees', async () => {
    const pool = newPool();
    fake.nextStartFails = true;
    await expect(pool.ensure('a', 'claude')).rejects.toMatchObject({
      reason: 'router_unavailable',
    });
    expect(pool.has('a')).toBe(false);
    fake.nextStartFails = false;
    await pool.ensure('a', 'claude');
    expect(pool.has('a')).toBe(true);
  });

  it('reports starting while a router comes up', async () => {
    const pool = newPool();
    const phases: string[] = [];
    const pending = pool.decide('a', 'claude', 'x', [], {
      ...options,
      onPhase: (phase) => phases.push(phase),
    });
    await vi.waitFor(() => expect(fake.instances[0]?.busy).toBe(true));
    fake.instances[0]?.release?.();
    await pending;
    expect(phases[0]).toBe('starting');
  });

  it('shrinks to a lower limit', async () => {
    const pool = newPool({ maxLive: 3 });
    for (const id of ['a', 'b', 'c']) await pool.ensure(id, 'claude');
    await pool.configure({ ...config, maxLive: 1 });
    expect(fake.instances.filter((i) => !i.stopped)).toHaveLength(1);
  });

  it('reclaims a router that has been idle too long', async () => {
    vi.useFakeTimers();
    try {
      const pool = newPool({ idleMs: 4000 });
      await pool.ensure('a', 'claude');
      await vi.advanceTimersByTimeAsync(6000);
      expect(pool.has('a')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
