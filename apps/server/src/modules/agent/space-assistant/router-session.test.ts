// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { createHash } from 'node:crypto';

import { AcpServiceError } from '@agenetes/acp-driver';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Event = { type: string; data: Record<string, unknown> };

/** What the fake agent does for each prompt it is given, in order. */
const script = vi.hoisted(() => ({
  turns: [] as Array<{
    events: Event[];
    hang?: boolean;
    /** Keeps running after it is told to stop. */
    deaf?: boolean;
    /** Waits this long before ending, ignoring nothing. */
    delayMs?: number;
  }>,
  prompts: [] as string[],
  rendered: [] as unknown[],
  closed: [] as string[],
  created: [] as unknown[],
  prepare: vi.fn(async () => {}),
  /** What the Profile says it runs on. */
  profile: { agentletId: 'a', executionRevision: 1 },
}));

vi.mock('../../workspace.js', () => ({ getWorkspaceHandle: () => null }));
vi.mock('@agenetes/agentlet-host', () => ({
  getAgentProfileRegistry: () => ({ getProfile: async () => ({ id: 'p' }) }),
}));
vi.mock('../../workspace/paths.js', () => ({
  canvasAcpNamespace: (id: string) => `ns:${id}`,
}));
vi.mock('../acp/profile-snapshot.js', () => ({
  profileSnapshot: (p: unknown) => ({ ...(p as object), ...script.profile }),
  recipeFromProfileSnapshot: () => ({}),
}));
vi.mock('../selectable-agent-profile.js', () => ({
  requireSelectableAgentProfile: async () => ({ id: 'p', alias: 'Claude' }),
}));
vi.mock('../agenetes/drivers.js', () => ({
  EXTERNAL_DRIVER_KIND: 'external',
  agenetes: {
    close: async (threadId: string) => {
      script.closed.push(threadId);
    },
    create: async (spec: unknown) => {
      script.created.push(spec);
      return {
        prepare: script.prepare,
        async *run(
          input: { content: string; rendered: unknown },
          ctx: { signal: AbortSignal },
        ) {
          script.prompts.push(input.content);
          script.rendered.push(input.rendered);
          const turn = script.turns.shift() ?? { events: [] };
          for (const event of turn.events) {
            if (ctx.signal.aborted) return;
            yield event;
          }
          if (turn.delayMs)
            await new Promise((resolve) => setTimeout(resolve, turn.delayMs));
          if (turn.deaf) await new Promise<void>(() => undefined);
          if (turn.hang) {
            await new Promise<void>((resolve) =>
              ctx.signal.addEventListener('abort', () => resolve()),
            );
            if (ctx.signal.aborted) throw ctx.signal.reason;
          }
        },
      };
    },
  },
}));

import { DEFAULT_ROUTER_POOL_CONFIG } from './router-pool.js';
import { ROUTER_SYSTEM_PROMPT } from './router-prompt.js';
import { RouterError, SpaceRouter } from './router-session.js';

const decision = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    spaceId: 'space-1',
    action: 'new_worker',
    worker: null,
    title: 'Chart',
    ...extra,
  });

const text = (content: string): Event => ({
  type: 'text_delta',
  data: { content },
});
const usage = (used: number): Event => ({
  type: 'session_usage_update',
  data: { used },
});

const config = {
  profileId: 'p',
  turnTimeoutMs: 200,
  compactTimeoutMs: 400,
  compactAtTokens: 1000,
};
const options = () => ({ signal: new AbortController().signal });

async function started(overrides: Partial<typeof config> = {}) {
  const router = new SpaceRouter('space-1', { ...config, ...overrides });
  await router.start();
  return router;
}

beforeEach(() => {
  script.turns = [];
  script.prompts = [];
  script.rendered = [];
  script.closed = [];
  script.created = [];
  script.prepare.mockReset();
  script.profile = { agentletId: 'a', executionRevision: 1 };
});

describe('SpaceRouter', () => {
  it('sends images as native parts only on the turn they belong to', async () => {
    const router = await started();
    const images = ['aW5r', 'Y3JvcA=='].map((data) => ({
      type: 'image' as const,
      mimeType: 'image/png',
      data,
    }));
    script.turns.push(
      { events: [text(decision())] },
      { events: [text(decision())] },
    );
    await router.decide('look', [], { ...options(), images });
    await router.decide('hello', [], options());
    expect(script.prompts[0]).toContain(ROUTER_SYSTEM_PROMPT);
    expect(script.prompts[0]).toContain('<message>look</message>');
    expect(script.rendered[0]).toEqual([
      {
        type: 'parts',
        parts: [{ type: 'text', text: script.prompts[0] }, ...images],
      },
    ]);
    expect(script.rendered[1]).toEqual([
      { type: 'text', text: script.prompts[1] },
    ]);
  });

  it('starts a session with only read-only tools and no host context', async () => {
    await started();
    expect(script.prepare).toHaveBeenCalledOnce();
    expect(script.prompts).toEqual([]);
    expect(script.created[0]).toMatchObject({ spec: { initialPreamble: [] } });
    const spec = script.created[0] as {
      spec: { launchPolicy: Record<string, unknown> };
    };
    expect(spec.spec.launchPolicy).toMatchObject({
      idleTimeoutSecs: 0,
      reserved: true,
      sessionNewMeta: {
        claudeCode: {
          options: { tools: ['Read', 'Grep', 'Glob'], settingSources: [] },
        },
      },
    });
  });

  it('gives a Profile that moved to another device or revision a thread of its own', async () => {
    await started();
    script.profile = { agentletId: 'b', executionRevision: 1 };
    await started();
    script.profile = { agentletId: 'b', executionRevision: 2 };
    await started();
    const ids = script.created.map(
      (spec) => (spec as { threadId: string }).threadId,
    );
    expect(new Set(ids).size).toBe(3);
  });

  it('never reopens the synthetic-turn thread for the same profile and session metadata', async () => {
    await started();
    const spec = script.created[0] as {
      threadId: string;
      spec: { launchPolicy: { sessionNewMeta: unknown } };
    };
    const legacy = createHash('sha256')
      .update(
        JSON.stringify([
          config.profileId,
          script.profile.agentletId,
          script.profile.executionRevision,
          spec.spec.launchPolicy.sessionNewMeta,
        ]),
      )
      .digest('hex')
      .slice(0, 12);
    expect(spec.threadId).not.toBe(`space-router-${legacy}`);
  });

  it('keeps one thread for one setup, and a thread of its own for another Profile', async () => {
    await started();
    await started();
    await new SpaceRouter('space-1', { ...config, profileId: 'other' }).start();
    const ids = script.created.map(
      (spec) => (spec as { threadId: string }).threadId,
    );
    expect(ids[0]).toMatch(/^space-router-[0-9a-f]{12}$/);
    expect(ids[1]).toBe(ids[0]);
    // A stored thread restores the workload it was made with, so a changed
    // Profile must not land on it.
    expect(ids[2]).not.toBe(ids[0]);
  });

  it('answers with a decision', async () => {
    const router = await started();
    script.turns.push({ events: [text(`Here: ${decision()}`), usage(600)] });
    await expect(
      router.decide('make a chart', [], options()),
    ).resolves.toMatchObject({
      action: 'new_worker',
      title: 'Chart',
    });
    expect(router.healthy).toBe(true);
    expect(script.prompts.at(-1)).toContain('<message>make a chart</message>');
  });

  it.each([
    [
      'a tool call that is not a read',
      { type: 'tool_call', data: { toolKind: 'execute' } },
    ],
    ['a tool call of no kind', { type: 'tool_call', data: {} }],
    ['a permission request', { type: 'permission_request', data: {} }],
  ])('stops at %s and cannot be trusted afterwards', async (_name, event) => {
    const router = await started();
    script.turns.push({ events: [event, text(decision())], hang: true });
    const failure = await router.decide('x', [], options()).catch((e) => e);
    expect(failure).toBeInstanceOf(RouterError);
    expect(failure.reason).toBe('tool_used');
    expect(router.healthy).toBe(false);
  });

  it('lets the router read', async () => {
    const router = await started();
    script.turns.push({
      events: [
        { type: 'tool_call', data: { toolKind: 'read' } },
        text(decision()),
      ],
    });
    await expect(router.decide('x', [], options())).resolves.toBeDefined();
    expect(router.healthy).toBe(true);
  });

  it.each([
    ['text that is not JSON', 'hello'],
    ['an unknown action', decision({ action: 'answer_inline' })],
    ['a decision about another Space', decision({ spaceId: 'space-2' })],
    ['extra fields', decision({ brief: 'x' })],
  ])('rejects %s', async (_name, answer) => {
    const router = await started();
    script.turns.push({ events: [text(answer)] });
    const failure = await router.decide('x', [], options()).catch((e) => e);
    expect(failure).toBeInstanceOf(RouterError);
    expect(failure.reason).toBe('invalid_decision');
  });

  it('accepts a slow worker choice but discards a decision unfinished at 180 s', async () => {
    vi.useFakeTimers();
    try {
      const router = await started(DEFAULT_ROUTER_POOL_CONFIG);
      script.turns.push(
        {
          events: [
            text(decision({ action: 'to_worker', worker: 'w1', title: '' })),
          ],
          delayMs: 179_999,
        },
        { events: [text(decision())], delayMs: 180_001 },
      );
      const first = router.decide(
        'one',
        [{ title: 'Chart', status: 'idle' }],
        options(),
      );
      await vi.advanceTimersByTimeAsync(179_999);
      await expect(first).resolves.toMatchObject({
        action: 'to_worker',
        worker: 'w1',
      });
      const late = expect(
        router.decide('two', [], options()),
      ).rejects.toMatchObject({ reason: 'timeout' });
      await vi.advanceTimersByTimeAsync(180_001);
      await late;
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels a turn that takes too long and keeps the session', async () => {
    const router = await started();
    script.turns.push({ events: [], hang: true });
    const failure = await router.decide('x', [], options()).catch((e) => e);
    expect(failure.reason).toBe('timeout');
    expect(router.healthy).toBe(true);
    // The next request is answered, not turned away because of the last one.
    script.turns.push({ events: [text(decision())] });
    await expect(router.decide('y', [], options())).resolves.toMatchObject({
      action: 'new_worker',
    });
  });

  it('cancels a turn the caller gave up on, and keeps the session', async () => {
    const router = await started({ turnTimeoutMs: 60_000 });
    script.turns.push({ events: [], hang: true });
    const controller = new AbortController();
    const pending = router
      .decide('x', [], { signal: controller.signal })
      .catch((e) => e);
    setTimeout(() => controller.abort(), 20);
    expect(((await pending) as RouterError).reason).toBe('timeout');
    expect(router.healthy).toBe(true);
  });

  it('does not take a request whose caller already left while it waited', async () => {
    const router = await started();
    script.turns.push({ events: [text(decision())], delayMs: 50 });
    const first = router.decide('a', [], options());
    const gone = new AbortController();
    const second = router
      .decide('b', [], { signal: gone.signal })
      .catch((e) => e);
    gone.abort();
    await first;
    expect(((await second) as RouterError).reason).toBe('timeout');
    // The second request was never sent.
    expect(script.prompts.some((p) => p.includes('<message>b</message>'))).toBe(
      false,
    );
    expect(script.prompts.some((p) => p.includes('<message>a</message>'))).toBe(
      true,
    );
    expect(router.healthy).toBe(true);
  });

  it('gives the session up when a cancelled turn does not end', async () => {
    vi.useFakeTimers();
    try {
      const router = await started();
      script.turns.push({ events: [], deaf: true });
      const pending = router.decide('x', [], options()).catch((e) => e);
      await vi.advanceTimersByTimeAsync(config.turnTimeoutMs + 3_100);
      expect(((await pending) as RouterError).reason).toBe('timeout');
      expect(router.healthy).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses to answer once a turn used a tool', async () => {
    const router = await started();
    script.turns.push({
      events: [{ type: 'tool_call', data: { toolKind: 'execute' } }],
      hang: true,
    });
    await router.decide('x', [], options()).catch(() => undefined);
    const failure = await router.decide('y', [], options()).catch((e) => e);
    expect(failure.reason).toBe('router_unavailable');
  });

  it('compacts between requests once the conversation is large', async () => {
    const router = await started();
    script.turns.push({ events: [text(decision()), usage(1500)] });
    script.turns.push({ events: [usage(200)] }); // the compaction
    script.turns.push({ events: [text(decision()), usage(300)] });
    const phases: string[] = [];
    await router.decide('one', [], options());
    // The next request waits behind the compaction and says so.
    await router.decide('two', [], {
      ...options(),
      onPhase: (phase) => phases.push(phase),
    });
    expect(script.prompts).toEqual([
      expect.stringContaining('<message>one</message>'),
      '/compact',
      expect.stringContaining('<message>two</message>'),
    ]);
    expect(phases[0]).toBe('compacting');
    expect(router.healthy).toBe(true);
  });

  it('answers a request that arrives during a slow compaction once it ends', async () => {
    const router = await started();
    script.turns.push({ events: [text(decision()), usage(1500)] });
    script.turns.push({ events: [usage(200)], delayMs: 150 }); // the compaction
    script.turns.push({ events: [text(decision()), usage(300)] });
    await router.decide('one', [], options());
    const phases: string[] = [];
    const started2 = Date.now();
    // The caller's own limit is longer than the compaction, so it is waited out.
    const decided = await router.decide('two', [], {
      signal: AbortSignal.timeout(2_000),
      onPhase: (phase) => phases.push(phase),
    });
    expect(decided.action).toBe('new_worker');
    expect(Date.now() - started2).toBeGreaterThanOrEqual(140);
    expect(phases).toEqual(['compacting', 'thinking']);
    expect(router.healthy).toBe(true);
  });

  it('times out preparation after 60 s and never adopts a late session', async () => {
    vi.useFakeTimers();
    try {
      let resume!: () => void;
      script.prepare.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          resume = resolve;
        }),
      );
      const router = new SpaceRouter('space-1', config);
      const pending = router.start().catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await pending).toMatchObject({ reason: 'timeout' });
      resume();
      await vi.advanceTimersByTimeAsync(0);
      expect(router.healthy).toBe(false);
      expect(script.prompts).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves a connection timeout during preparation', async () => {
    script.prepare.mockRejectedValueOnce(
      new AcpServiceError('connect_timeout', 'slow handshake'),
    );
    await expect(started()).rejects.toMatchObject({ reason: 'timeout' });
  });

  it('propagates a compaction timeout to a request waiting behind it', async () => {
    vi.useFakeTimers();
    try {
      const router = await started();
      script.turns.push(
        { events: [text(decision()), usage(1500)] },
        { events: [], hang: true },
      );
      await router.decide('one', [], options());
      const waiting = expect(
        router.decide('two', [], options()),
      ).rejects.toMatchObject({ reason: 'timeout' });
      await vi.advanceTimersByTimeAsync(config.compactTimeoutMs);
      await waiting;
      expect(script.prompts).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is replaced when compaction fails', async () => {
    const router = await started();
    script.turns.push({ events: [text(decision()), usage(1500)] });
    script.turns.push({ events: [{ type: 'error', data: { error: 'nope' } }] });
    await router.decide('one', [], options());
    await router.decide('two', [], options()).catch(() => undefined);
    expect(router.healthy).toBe(false);
  });

  it('closes its session when stopped', async () => {
    const router = await started();
    await router.stop();
    // The way every conversation is closed, under the one thread a Space's router uses.
    expect(script.closed.at(-1)).toMatch(/^space-router-[0-9a-f]{12}$/);
    expect(router.healthy).toBe(false);
  });
});
