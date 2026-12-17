// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  return {
    thread: {
      messageStatus: vi.fn(),
      resolveFixedTarget: vi.fn(),
      resolveTarget: vi.fn(),
      resolveBinding: vi.fn(),
      isActive: vi.fn(),
      submit: vi.fn(),
      inbox: { store: { snapshot: vi.fn() }, steer: vi.fn() },
    },
    create: vi.fn(),
    execute: vi.fn(),
    canvas: { state: { nodes: [] as unknown[], edges: [] as unknown[] } },
    live: vi.fn(),
  };
});

vi.mock('../agenetes/drivers.js', () => ({ agenetes: { get: mocks.live } }));
vi.mock('../agent-node.service.js', () => ({
  agentNodeService: { create: mocks.create },
}));
vi.mock('../agent-thread.service.js', () => ({
  agentThreadService: mocks.thread,
}));
vi.mock('../conversation/envelope.js', () => ({
  buildChatEnvelope: vi.fn(async () => ({ user: { text: '' } })),
}));
vi.mock('../../canvas/canvas-executor.js', () => ({
  executeOnServer: mocks.execute,
}));
vi.mock('../../storage/index.js', () => ({
  space: () => ({ read: async () => mocks.canvas }),
}));
vi.mock('../../workspace/paths.js', () => ({
  canvasAcpNamespace: (id: string) => `ns:${id}`,
}));

import {
  deliverNewWorker,
  deliverToWorker,
  NotDeliveredError,
  WorkerGoneError,
} from './dispatch-delivery.js';

import type { DispatchRecord } from './dispatch-store.js';

const record = (over: Partial<DispatchRecord> = {}): DispatchRecord => ({
  requestId: 'req-1',
  canvasId: 'space-1',
  workspaceId: 'w',
  owner: null,
  body: {
    requestId: 'req-1',
    canvasId: 'space-1',
    turn: { content: 'add a column' },
    placement: { x: 10, y: 20 },
    sourceNodeIds: [],
    agentBinding: { kind: 'external', profileId: 'claude', alias: 'Claude' },
  },
  routerProfileId: 'claude',
  stage: 'decided',
  createdAt: 0,
  updatedAt: 0,
  attempts: 0,
  decision: {
    action: 'to_worker',
    workerThreadId: 'thread-w',
    title: 'Chart',
    nodeId: null,
    threadId: null,
  },
  ...over,
});

const target = (binding: 'external' | 'internal' = 'external') => ({
  nodeId: 'node-w',
  threadId: 'thread-w',
  agentBinding:
    binding === 'external'
      ? { kind: 'external', profileId: 'claude', alias: 'Claude' }
      : { kind: 'internal' },
  agentMode: 'ask',
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.thread.messageStatus.mockResolvedValue({ status: 'unknown' });
  mocks.thread.resolveFixedTarget.mockResolvedValue(target());
  mocks.thread.resolveTarget.mockResolvedValue(target());
  mocks.thread.isActive.mockReturnValue(false);
  mocks.thread.resolveBinding.mockImplementation(
    async (options: { fixedTarget?: { agentBinding: unknown } }) =>
      options.fixedTarget?.agentBinding ?? { kind: 'internal' },
  );
  mocks.thread.submit.mockResolvedValue({});
  mocks.thread.inbox.store.snapshot.mockResolvedValue({
    paused: false,
    revision: 0,
    messages: [],
  });
  mocks.thread.inbox.steer.mockResolvedValue({ outcome: 'queued' });
  mocks.live.mockReturnValue({});
  mocks.canvas.state = { nodes: [], edges: [] };
});

describe('deliverToWorker', () => {
  const submitted = () => mocks.thread.submit.mock.calls[0];

  it('reports a worker that left the Space', async () => {
    mocks.thread.resolveFixedTarget.mockResolvedValue(null);
    mocks.thread.resolveTarget.mockResolvedValue(null);
    await expect(deliverToWorker(record())).rejects.toBeInstanceOf(
      WorkerGoneError,
    );
  });

  it('counts a message the worker took before its node was deleted as delivered, not as a worker gone', async () => {
    mocks.thread.resolveFixedTarget.mockResolvedValue(null);
    mocks.thread.resolveTarget.mockResolvedValue(null);
    mocks.thread.messageStatus.mockResolvedValue({ status: 'accepted' });
    expect(await deliverToWorker(record())).toMatchObject({
      kind: 'to_worker',
      delivery: 'new_turn',
    });
    expect(mocks.thread.submit).not.toHaveBeenCalled();
  });

  it("puts the message in the worker's Inbox without waiting for a turn, once per request id", async () => {
    const outcome = await deliverToWorker(record());
    expect(outcome).toMatchObject({ kind: 'to_worker', delivery: 'new_turn' });
    expect(submitted()?.[0]).toMatchObject({
      threadId: 'thread-w',
      requestId: 'req-1',
      canvasId: 'space-1',
    });
    expect(submitted()?.[1]).toBe('space-assistant');
    // A receipt only: the Inbox runs the turn, and a Stop's pause is not lifted.
    expect(submitted()?.[2]).toMatchObject({ noWait: true });
    expect(submitted()?.[2]).not.toHaveProperty('resumeInbox');
  });

  it.each(['queued', 'dispatching', 'accepted', 'completed'])(
    'does not send again when the Inbox already has the request (%s)',
    async (status) => {
      mocks.thread.messageStatus.mockResolvedValue({ status });
      await deliverToWorker(record());
      expect(mocks.thread.submit).not.toHaveBeenCalled();
    },
  );

  it('reports a message the Inbox holds in doubt, and never sends it again', async () => {
    mocks.thread.messageStatus.mockResolvedValue({ status: 'uncertain' });
    const outcome = await deliverToWorker(record());
    expect(outcome).toMatchObject({ unconfirmed: true });
    expect(mocks.thread.submit).not.toHaveBeenCalled();
  });

  it.each(['failed', 'cancelled'])(
    'fails, not retries, a message the Inbox has %s',
    async (status) => {
      mocks.thread.messageStatus.mockResolvedValue({ status });
      await expect(deliverToWorker(record())).rejects.toBeInstanceOf(
        NotDeliveredError,
      );
    },
  );

  it('says it queued behind what the Inbox already holds', async () => {
    mocks.thread.inbox.store.snapshot.mockResolvedValue({
      paused: false,
      revision: 1,
      messages: [{ id: 'someone-else' }],
    });
    expect((await deliverToWorker(record())).delivery).toBe('next_turn');
    expect(mocks.thread.inbox.steer).not.toHaveBeenCalled();
  });

  it('asks the Inbox to steer a text-only message into a running turn, which claims it first', async () => {
    mocks.thread.isActive.mockReturnValue(true);
    mocks.thread.inbox.steer.mockResolvedValue({ outcome: 'injected' });
    const outcome = await deliverToWorker(record());
    expect(outcome.delivery).toBe('steered');
    expect(mocks.thread.inbox.steer).toHaveBeenCalledWith(
      'space-1',
      'thread-w',
      'req-1',
    );
    // The message is in the Inbox before anything claims it.
    expect(mocks.thread.submit.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.thread.inbox.steer.mock.invocationCallOrder[0]!,
    );
  });

  it('leaves the message queued when the Inbox did not inject it', async () => {
    mocks.thread.isActive.mockReturnValue(true);
    expect((await deliverToWorker(record())).delivery).toBe('next_turn');
  });

  it('reports an injection the Inbox could not confirm', async () => {
    mocks.thread.isActive.mockReturnValue(true);
    mocks.thread.inbox.steer.mockResolvedValue({ outcome: 'uncertain' });
    expect(await deliverToWorker(record())).toMatchObject({
      delivery: 'steered',
      unconfirmed: true,
    });
  });

  it('does not steer while a Stop keeps the conversation paused', async () => {
    mocks.thread.isActive.mockReturnValue(true);
    mocks.thread.inbox.store.snapshot.mockResolvedValue({
      paused: true,
      revision: 1,
      messages: [],
    });
    expect((await deliverToWorker(record())).delivery).toBe('next_turn');
    expect(mocks.thread.inbox.steer).not.toHaveBeenCalled();
  });

  it('asks for another worker when the sender may not use the device of this one, instead of failing', async () => {
    mocks.thread.submit.mockRejectedValue(
      Object.assign(new Error('Device access required'), {
        code: 'DEVICE_ACCESS_REQUIRED',
      }),
    );
    await expect(deliverToWorker(record())).rejects.toBeInstanceOf(
      WorkerGoneError,
    );
  });

  it('never steers a message that carries more than text', async () => {
    mocks.thread.isActive.mockReturnValue(true);
    const withContext = record();
    withContext.body.turn.canvasContext = {
      selectedNodes: [{ id: 'n', type: 'note' } as never],
    };
    expect((await deliverToWorker(withContext)).delivery).toBe('next_turn');
    expect(mocks.thread.inbox.steer).not.toHaveBeenCalled();
  });

  it('never steers a message that quotes comments', async () => {
    mocks.thread.isActive.mockReturnValue(true);
    const quoting = record();
    quoting.body.turn.quotedComments = [{ id: 'c' } as never];
    await deliverToWorker(quoting);
    expect(mocks.thread.inbox.steer).not.toHaveBeenCalled();
  });

  it('says it woke a worker whose process was reclaimed, and does not steer it', async () => {
    mocks.live.mockReturnValue(undefined);
    mocks.thread.isActive.mockReturnValue(true);
    const outcome = await deliverToWorker(record());
    expect(outcome.delivery).toBe('woken');
    expect(mocks.thread.inbox.steer).not.toHaveBeenCalled();
  });

  it('reaches a node the person made by hand, which is not fixed to an Agent', async () => {
    mocks.thread.resolveFixedTarget.mockResolvedValue(null);
    mocks.thread.resolveTarget.mockResolvedValue({
      nodeId: 'node-w',
      threadId: 'thread-w',
      agentMode: 'ask',
      agentBinding: { kind: 'internal' },
    });
    const outcome = await deliverToWorker(record());
    expect(outcome).toMatchObject({ kind: 'to_worker', delivery: 'new_turn' });
    // Its Agent is not bound yet, so the message carries the person's own.
    expect(submitted()?.[0]).toMatchObject({
      requestBinding: { kind: 'internal' },
    });
  });

  it('asks for another worker when this one cannot take drawn input', async () => {
    mocks.thread.resolveFixedTarget.mockResolvedValue(target('internal'));
    const drawn = record();
    drawn.body.turn.inputKind = 'ink-intent';
    await expect(deliverToWorker(drawn)).rejects.toBeInstanceOf(
      WorkerGoneError,
    );
    expect(mocks.thread.submit).not.toHaveBeenCalled();
  });
});

describe('deliverNewWorker', () => {
  const fresh = (over: Partial<DispatchRecord> = {}) =>
    record({
      decision: {
        action: 'new_worker',
        workerThreadId: null,
        title: 'Chart',
        nodeId: 'node-new',
        threadId: 'thread-new',
      },
      ...over,
    });

  beforeEach(() => {
    mocks.create.mockResolvedValue({
      nodeId: 'node-new',
      threadId: 'thread-new',
    });
    mocks.thread.resolveFixedTarget.mockResolvedValue({
      ...target(),
      nodeId: 'node-new',
      threadId: 'thread-new',
    });
  });

  it('creates the node under the reserved ids and sends the message', async () => {
    const outcome = await deliverNewWorker(fresh());
    expect(mocks.create).toHaveBeenCalledWith(
      expect.objectContaining({
        canvasId: 'space-1',
        profileId: 'claude',
        position: { x: 10, y: 20 },
        nodeId: 'node-new',
        threadId: 'thread-new',
        label: 'Chart',
        agentMode: 'ask',
      }),
    );
    expect(mocks.thread.submit).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: 'thread-new', requestId: 'req-1' }),
      'space-assistant',
      expect.objectContaining({ noWait: true }),
    );
    expect(outcome).toEqual({
      kind: 'new_worker',
      nodeId: 'node-new',
      threadId: 'thread-new',
      title: 'Chart',
    });
  });

  it('runs the built-in agent in operate mode', async () => {
    const internal = fresh();
    internal.body.agentBinding = { kind: 'internal' };
    await deliverNewWorker(internal);
    expect(mocks.create).toHaveBeenCalledWith(
      expect.objectContaining({ profileId: 'huabu', agentMode: 'operate' }),
    );
  });

  it('connects the sources that exist and are not yet connected', async () => {
    mocks.canvas.state = {
      nodes: [{ id: 'src-1' }, { id: 'src-2' }],
      edges: [{ source: 'src-2', target: 'node-new' }],
    };
    const withSources = fresh();
    withSources.body.sourceNodeIds = ['src-1', 'src-2', 'src-gone'];
    await deliverNewWorker(withSources);
    expect(mocks.execute).toHaveBeenCalledTimes(1);
    const commands = mocks.execute.mock.calls[0]?.[0].commands;
    expect(commands[0].edges).toEqual([
      expect.objectContaining({ source: 'src-1', target: 'node-new' }),
    ]);
  });

  it('is safe to run again: nothing is duplicated', async () => {
    mocks.create.mockResolvedValue({
      nodeId: 'node-new',
      threadId: 'thread-new',
      existed: true,
    });
    mocks.thread.messageStatus.mockResolvedValue({ status: 'accepted' });
    mocks.canvas.state = {
      nodes: [{ id: 'src-1' }],
      edges: [{ source: 'src-1', target: 'node-new' }],
    };
    const again = fresh();
    again.body.sourceNodeIds = ['src-1'];
    await deliverNewWorker(again);
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(mocks.thread.submit).not.toHaveBeenCalled();
  });

  it('needs the ids the decision reserved', async () => {
    await expect(
      deliverNewWorker(
        fresh({
          decision: {
            action: 'new_worker',
            workerThreadId: null,
            title: '',
            nodeId: null,
            threadId: null,
          },
        }),
      ),
    ).rejects.toThrow(/reserved/);
  });
});
