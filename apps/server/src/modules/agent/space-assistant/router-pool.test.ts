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
  /** Held by a router's `stop` until it resolves. */
  stopGate: null as Promise<void> | null,
  /** Held by a router's `start` until it resolves. */
  startGate: null as Promise<void> | null,
  events: [] as string[],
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
      fake.events.push('start');
      await fake.startGate;
      if (this.startFails) {
        throw new Error('cannot start');
      }
    }
    async stop() {
      await fake.stopGate;
      fake.events.push('stopped');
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
import { RouterError } from './router-session.js';

const ws = vi.hoisted(() => ({ id: 'w1' }));
vi.mock('../../workspace.js', () => ({
  getWorkspaceHandle: () => ({ workspaceId: ws.id }),
}));

const config = {
  maxLive: 2,
  idleMs: 60_000,
  turnTimeoutMs: 1000,
  compactTimeoutMs: 5000,
  compactAtTokens: 1000,
  startFailureBackoffMs: 60_000,
};
/** Whether a Space has a router that is running (not stopped). */
const isLive = (spaceId: string) =>
  fake.instances.some((i) => i.spaceId === spaceId && !i.stopped);
const pools: RouterPool[] = [];
const newPool = (overrides = {}) => {
  const pool = new RouterPool({ ...config, ...overrides });
  pools.push(pool);
  return pool;
};
const options = { signal: new AbortController().signal };

afterEach(async () => {
  ws.id = 'w1';
  await Promise.all(pools.splice(0).map((pool) => pool.stopAll()));
  fake.instances.length = 0;
  fake.nextStartFails = false;
  fake.stopGate = null;
  fake.startGate = null;
  fake.events.length = 0;
});

describe('RouterPool', () => {
  it('drains pending startup and rejects new sessions during shutdown', async () => {
    const pool = newPool();
    let resume!: () => void;
    fake.startGate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const preheat = pool.ensure('a', 'claude');
    await vi.waitFor(() => expect(fake.instances).toHaveLength(1));
    const closing = pool.stopAll();
    await expect(pool.ensure('b', 'claude')).rejects.toMatchObject({
      reason: 'router_unavailable',
    });
    expect(fake.events).toEqual(['start']);
    resume();
    await expect(preheat).rejects.toMatchObject({
      reason: 'router_unavailable',
    });
    await closing;
    expect(fake.events).toEqual(['start', 'stopped']);
  });

  it('drains an eviction without starting its waiting replacements on shutdown', async () => {
    const pool = newPool();
    await pool.ensure('a', 'claude');
    let resume!: () => void;
    fake.stopGate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const replacements = Promise.allSettled([
      pool.ensure('a', 'other'),
      pool.ensure('a', 'claude'),
    ]);
    const closing = pool.stopAll();
    resume();
    await closing;
    expect(await replacements).toMatchObject([
      { status: 'rejected', reason: { reason: 'router_unavailable' } },
      { status: 'rejected', reason: { reason: 'router_unavailable' } },
    ]);
    expect(fake.events).toEqual(['start', 'stopped']);
  });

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
    expect(isLive('a')).toBe(true);
    expect(isLive('b')).toBe(false);
    expect(isLive('c')).toBe(true);
    expect(fake.instances.find((i) => i.spaceId === 'b')?.stopped).toBe(true);
  });

  it('never reclaims a router that is busy', async () => {
    const pool = newPool({ maxLive: 1 });
    const working = pool.decide('a', 'claude', 'x', [], options);
    await vi.waitFor(() => expect(fake.instances[0]?.busy).toBe(true));
    await expect(pool.ensure('b', 'claude')).rejects.toMatchObject({
      reason: 'pool_full',
    });
    expect(isLive('a')).toBe(true);
    fake.instances[0]?.release?.();
    await working;
    await pool.ensure('b', 'claude');
    expect(isLive('a')).toBe(false);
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

  it('neither reuses nor closes a busy router for another Profile', async () => {
    const pool = newPool();
    const working = pool.decide('a', 'claude', 'x', [], options);
    await vi.waitFor(() => expect(fake.instances[0]?.busy).toBe(true));
    await expect(pool.ensure('a', 'other')).rejects.toMatchObject({
      reason: 'router_unavailable',
    });
    expect(fake.instances).toHaveLength(1);
    expect(fake.instances[0]?.stopped).toBe(false);
    fake.instances[0]?.release?.();
    await working;
    await pool.ensure('a', 'other');
    expect(fake.instances).toHaveLength(2);
    expect(fake.instances[1]?.profileId).toBe('other');
  });

  it('gives the Profile asked for even when another is still starting', async () => {
    const pool = newPool();
    let open: () => void = () => undefined;
    fake.startGate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const preheat = pool.ensure('a', 'claude');
    await vi.waitFor(() => expect(fake.instances).toHaveLength(1));
    const wanted = pool.ensure('a', 'other');
    open();
    await preheat;
    const router = (await wanted) as unknown as { profileId: string };
    expect(router.profileId).toBe('other');
    expect(fake.instances[0]?.stopped).toBe(true);
  });

  it('reuses a router that is still starting for the same Profile', async () => {
    const pool = newPool();
    let open: () => void = () => undefined;
    fake.startGate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const preheat = pool.ensure('a', 'claude');
    await vi.waitFor(() => expect(fake.instances).toHaveLength(1));
    const joined = pool.ensure('a', 'claude');
    open();
    await preheat;
    expect(await joined).toBe(fake.instances[0]);
    expect(fake.instances).toHaveLength(1);
    expect(fake.instances[0]?.stopped).toBe(false);
  });

  it('builds no router for another Workspace when it was switched while one was being closed', async () => {
    const pool = newPool();
    await pool.ensure('a', 'claude');
    const first = fake.instances[0];
    if (first) first.healthy = false;
    let open: () => void = () => undefined;
    fake.stopGate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const replacement = pool.ensure('a', 'claude');
    await new Promise((resolve) => setTimeout(resolve, 10));
    ws.id = 'w2';
    open();
    await expect(replacement).rejects.toMatchObject({
      reason: 'router_unavailable',
    });
    expect(fake.instances).toHaveLength(1);
  });

  it('starts a replacement only after the one it replaces has closed', async () => {
    const pool = newPool();
    await pool.ensure('a', 'claude');
    let open: () => void = () => undefined;
    fake.stopGate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const first = fake.instances[0];
    if (first) first.healthy = false;
    fake.events.length = 0;
    const replacement = pool.ensure('a', 'claude');
    const concurrent = pool.ensure('a', 'claude');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fake.events).toEqual([]);
    open();
    expect(await concurrent).toBe(await replacement);
    expect(fake.events).toEqual(['stopped', 'start']);
  });

  it('rechecks the Profile claimed while another Space was closing', async () => {
    const pool = newPool({ maxLive: 1 });
    await pool.ensure('b', 'other');
    let resume!: () => void;
    fake.stopGate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const waiting = pool.ensure('a', 'claude');
    const working = pool.decide('a', 'other', 'x', [], options);
    await vi.waitFor(() => expect(fake.instances[1]?.busy).toBe(true));
    resume();
    await expect(waiting).rejects.toMatchObject({
      reason: 'router_unavailable',
    });
    fake.instances[1]?.release?.();
    await working;
  });

  it('forgets a router that failed to start, as the reason the caller sees', async () => {
    const pool = newPool({ startFailureBackoffMs: 0 });
    fake.nextStartFails = true;
    await expect(pool.ensure('a', 'claude')).rejects.toMatchObject({
      reason: 'router_unavailable',
    });
    await vi.waitFor(() => expect(isLive('a')).toBe(false));
    fake.nextStartFails = false;
    await pool.ensure('a', 'claude');
    expect(isLive('a')).toBe(true);
  });

  it('allows another start after a timed-out preheat instead of reporting unavailable', async () => {
    const pool = newPool();
    fake.startGate = Promise.reject(new RouterError('timeout', 'slow start'));
    await expect(pool.ensure('a', 'claude')).rejects.toMatchObject({
      reason: 'timeout',
    });
    fake.startGate = null;
    await pool.ensure('a', 'claude');
    expect(fake.events).toEqual(['start', 'stopped', 'start']);
  });

  it('does not make every message wait for a router that just failed to start', async () => {
    const pool = newPool();
    fake.nextStartFails = true;
    await expect(pool.ensure('a', 'claude')).rejects.toMatchObject({
      reason: 'router_unavailable',
    });

    fake.nextStartFails = false;
    const started = fake.instances.length;
    await expect(pool.ensure('a', 'claude')).rejects.toMatchObject({
      reason: 'router_unavailable',
    });
    // The second message did not try to start one.
    expect(fake.instances).toHaveLength(started);
    // Another Space is not held back by it.
    await pool.ensure('b', 'claude');
    expect(isLive('b')).toBe(true);
  });

  it('reports startup failure before late cleanup, but drains it on shutdown', async () => {
    const pool = newPool();
    fake.nextStartFails = true;
    let resume!: () => void;
    fake.stopGate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    try {
      await expect(pool.ensure('a', 'claude')).rejects.toMatchObject({
        reason: 'router_unavailable',
      });
      expect(fake.events).toEqual(['start']);
    } finally {
      resume();
      await pool.stopAll();
    }
    expect(fake.events).toEqual(['start', 'stopped']);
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

  it('reclaims a router that has been idle too long', async () => {
    vi.useFakeTimers();
    try {
      const pool = newPool({ idleMs: 4000 });
      await pool.ensure('a', 'claude');
      await vi.advanceTimersByTimeAsync(6000);
      expect(isLive('a')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the same Space id in two Workspaces apart', async () => {
    const pool = newPool();
    const first = await pool.ensure('same', 'claude');
    ws.id = 'w2';
    const second = await pool.ensure('same', 'claude');
    expect(second).not.toBe(first);
    expect(fake.instances).toHaveLength(2);
    expect(fake.instances[0]?.stopped).toBe(false);
    ws.id = 'w1';
    expect(isLive('same')).toBe(true);
    expect(await pool.ensure('same', 'claude')).toBe(first);
  });
});
