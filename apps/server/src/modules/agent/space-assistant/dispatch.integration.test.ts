// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * The state machine and the real delivery layer together, with the Server
 * stopping at the worst moments: whatever happens, a message makes one node
 * and one turn.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const world = vi.hoisted(() => ({
  nodes: [] as Array<{ id: string; data: { threadId: string } }>,
  /** The messages the Inbox holds, one per request id. */
  turns: [] as Array<{ threadId: string; requestId: string }>,
  status: 'accepted',
  creates: 0,
  /** Make the next submit hang, as if the Server stopped while it ran. */
  hangNextSubmit: false,
}));

vi.mock('../../storage/index.js', async () => {
  const support = await import('./dispatch-storage.test-support.js');
  const { dispatchStorageModule: storage } = support;
  return {
    ...storage,
    space: (canvasId: string) => ({
      ...storage.space(canvasId),
      read: async () => ({ state: { nodes: world.nodes, edges: [] } }),
    }),
  };
});
vi.mock('../../workspace.js', () => ({
  getWorkspaceHandle: () => ({ workspaceId: 'w1' }),
  acquireWorkspaceOperationLease: () => ({ release: () => undefined }),
}));
vi.mock('../../identity/personal-settings.js', () => ({
  personalOwnerKey: () => null,
  callerAccess: () => null,
}));
vi.mock('../../workspace/paths.js', () => ({
  canvasAcpNamespace: (id: string) => id,
}));
vi.mock('./settings.js', () => ({
  getSpaceAssistantSettings: async () => ({ enabled: true }),
  resolveRouterProfileId: async () => 'claude',
}));
vi.mock('./router-pool.js', () => ({ routerPool: {} }));
vi.mock('./router-session.js', () => ({
  RouterError: class RouterError extends Error {},
}));
vi.mock('../agenetes/drivers.js', () => ({ agenetes: { get: () => ({}) } }));
vi.mock('../conversation/envelope.js', () => ({
  buildChatEnvelope: async () => ({ user: { text: '' } }),
}));
vi.mock('../../canvas/canvas-executor.js', () => ({
  executeOnServer: async () => ({}),
}));
vi.mock('../agent-node.service.js', () => ({
  agentNodeService: {
    // Like the real one: a node under a given id is made once.
    create: async (input: { nodeId: string; threadId: string }) => {
      world.creates += 1;
      const existed = world.nodes.some((n) => n.id === input.nodeId);
      if (!existed)
        world.nodes.push({
          id: input.nodeId,
          data: { threadId: input.threadId },
        });
      return { nodeId: input.nodeId, threadId: input.threadId, existed };
    },
  },
}));
vi.mock('../agent-thread.service.js', () => {
  const target = (threadId: string) => {
    const node = world.nodes.find((n) => n.data.threadId === threadId);
    return node
      ? {
          nodeId: node.id,
          threadId,
          agentBinding: { kind: 'internal' },
          agentMode: 'operate',
        }
      : null;
  };
  return {
    agentThreadService: {
      messageStatus: async (_c: string, threadId: string, id: string) =>
        world.turns.some((t) => t.threadId === threadId && t.requestId === id)
          ? {
              status: world.status,
              error:
                world.status === 'failed'
                  ? 'External agent capacity is exhausted'
                  : undefined,
            }
          : { status: 'unknown' },
      resolveFixedTarget: async (_c: string, threadId: string) =>
        target(threadId),
      resolveTarget: async (_c: string, threadId: string) => target(threadId),
      resolveBinding: async () => ({ kind: 'internal' }),
      isActive: () => false,
      // The Inbox: one message per request id, a repeat changes nothing.
      submit: async (options: { threadId: string; requestId: string }) => {
        if (world.hangNextSubmit) {
          world.hangNextSubmit = false;
          return new Promise(() => undefined);
        }
        if (
          !world.turns.some(
            (t) =>
              t.threadId === options.threadId &&
              t.requestId === options.requestId,
          )
        )
          world.turns.push({
            threadId: options.threadId,
            requestId: options.requestId,
          });
        return {};
      },
      inbox: {
        store: {
          snapshot: async () => ({ paused: false, revision: 0, messages: [] }),
        },
      },
    },
  };
});

import { deliverNewWorker, deliverToWorker } from './dispatch-delivery.js';
import { SpaceDispatchService } from './dispatch-service.js';
import { resetDispatchStorage } from './dispatch-storage.test-support.js';
import { dispatchStore } from './dispatch-store.js';

import type { SpaceDispatchBody, SpaceDispatchView } from '@huabu/shared';

const body = (requestId: string): SpaceDispatchBody => ({
  workspaceId: 'w1',
  requestId,
  canvasId: 'space-1',
  turn: { content: 'make a chart' },
  placement: { x: 0, y: 0 },
  sourceNodeIds: [],
  agentBinding: { kind: 'internal' },
});

/** A Server process: the real state machine and delivery over the shared store. */
function boot(decision: {
  action: 'new_worker' | 'to_worker';
  worker: string | null;
}) {
  return new SpaceDispatchService({
    store: dispatchStore,
    readWorkers: async () => ({
      nodes: [],
      workers: world.nodes.map((n) => ({
        nodeId: n.id,
        threadId: n.data.threadId,
        title: 'Chart',
        status: 'idle' as const,
      })),
    }),
    canWrite: async () => true,
    decide: async () => ({
      spaceId: 'space-1',
      title: 'Chart',
      ...decision,
    }),
    deliverNewWorker,
    deliverToWorker,
    now: Date.now,
  });
}

async function until(
  service: SpaceDispatchService,
  want: (view: SpaceDispatchView) => boolean,
): Promise<SpaceDispatchView> {
  for (let i = 0; i < 300; i++) {
    const view = await service.get('r1', 'space-1');
    if (view && want(view)) return view;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('did not get there');
}

beforeEach(() => {
  resetDispatchStorage();
  world.nodes = [];
  world.turns = [];
  world.status = 'accepted';
  world.creates = 0;
  world.hangNextSubmit = false;
});

describe('a dispatch across a restart', () => {
  it.each(['new_worker', 'to_worker'] as const)(
    'keeps %s open while starting and reports a capacity failure without a second submission',
    async (action) => {
      if (action === 'to_worker')
        world.nodes.push({ id: 'node-w', data: { threadId: 'thread-w' } });
      const decision = {
        action,
        worker: action === 'new_worker' ? null : 'w1',
      };
      world.status = 'dispatching';
      const first = boot(decision);
      await first.submit(body('r1'));
      await vi.waitFor(async () =>
        expect((await dispatchStore.open())[0]?.outcome?.threadId).toBeTruthy(),
      );
      expect((await first.get('r1', 'space-1'))?.phase).toBe('delivering');
      first.stop();
      world.status = 'failed';
      const second = boot(decision);
      second.kick();
      const view = await until(second, (v) => v.phase === 'failed');
      expect(view.error).toContain('capacity is exhausted');
      expect((await second.submit(body('r1'))).phase).toBe('failed');
      expect(world.turns).toHaveLength(1);
      expect(world.creates).toBe(action === 'new_worker' ? 1 : 0);
      second.stop();
    },
  );

  it('makes one node and one Inbox message when the Server stops after making the node', async () => {
    world.hangNextSubmit = true;
    const first = boot({ action: 'new_worker', worker: null });
    await first.submit(body('r1'));
    await until(first, (v) => v.phase === 'delivering');
    await vi.waitFor(() => expect(world.nodes).toHaveLength(1));
    first.stop();

    const second = boot({ action: 'new_worker', worker: null });
    second.kick();
    const view = await until(second, (v) => v.phase === 'done');
    expect(view.outcome?.kind).toBe('new_worker');
    expect(world.nodes).toHaveLength(1);
    expect(world.turns).toHaveLength(1);
    // The router is not asked again, and the node is the one reserved before.
    expect(view.outcome?.nodeId).toBe(world.nodes[0]?.id);
  });

  it('queues no second message when the Server stops after the message was queued', async () => {
    const first = boot({ action: 'new_worker', worker: null });
    const real = dispatchStore.update;
    // The message is queued, but the Server dies before it can write "done".
    const spy = vi
      .spyOn(dispatchStore, 'update')
      .mockImplementation(async (id, patch, now) => {
        if (patch.stage === 'done') return new Promise(() => undefined);
        return real(id, patch, now);
      });
    await first.submit(body('r1'));
    await vi.waitFor(() => expect(world.turns).toHaveLength(1));
    first.stop();
    spy.mockRestore();

    const second = boot({ action: 'new_worker', worker: null });
    second.kick();
    const view = await until(second, (v) => v.phase === 'done');
    expect(view.phase).toBe('done');
    expect(world.nodes).toHaveLength(1);
    expect(world.turns).toHaveLength(1);
  });

  it('queues a hand-over once even when the Server stops after the message was queued', async () => {
    world.nodes.push({ id: 'node-w', data: { threadId: 'thread-w' } });
    const first = boot({ action: 'to_worker', worker: 'w1' });
    const real = dispatchStore.update;
    const spy = vi
      .spyOn(dispatchStore, 'update')
      .mockImplementation(async (id, patch, now) => {
        if (patch.stage === 'done') return new Promise(() => undefined);
        return real(id, patch, now);
      });
    await first.submit(body('r1'));
    await vi.waitFor(() => expect(world.turns).toHaveLength(1));
    first.stop();
    spy.mockRestore();

    const second = boot({ action: 'to_worker', worker: 'w1' });
    second.kick();
    await until(second, (v) => v.phase === 'done');
    expect(world.turns).toHaveLength(1);
    expect(world.nodes).toHaveLength(1);
  });
});
