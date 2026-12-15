// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  class AgentThreadBusyError extends Error {}
  class InkAgentModeError extends Error {}
  return {
    AgentThreadBusyError,
    InkAgentModeError,
    thread: {
      hasAcceptedRequest: vi.fn(),
      resolveFixedTarget: vi.fn(),
      resolveTarget: vi.fn(),
      isActive: vi.fn(),
      invoke: vi.fn(),
    },
    steer: vi.fn(),
    create: vi.fn(),
    execute: vi.fn(),
    canvas: { state: { nodes: [] as unknown[], edges: [] as unknown[] } },
    live: vi.fn(),
  };
});

vi.mock('../acp/steer.js', () => ({ steerThread: mocks.steer }));
vi.mock('../agenetes/drivers.js', () => ({ agenetes: { get: mocks.live } }));
vi.mock('../agent-node.service.js', () => ({
  agentNodeService: { create: mocks.create },
}));
vi.mock('../agent-thread.service.js', () => ({
  AgentThreadBusyError: mocks.AgentThreadBusyError,
  agentThreadService: mocks.thread,
}));
vi.mock('../ink-response.js', () => ({
  InkAgentModeError: mocks.InkAgentModeError,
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
  DeliveryLater,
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

function invocation() {
  return {
    acceptance: Promise.resolve({ threadId: 'thread-w', turnStartSeq: 1 }),
    events: (async function* () {})(),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.thread.hasAcceptedRequest.mockResolvedValue(false);
  mocks.thread.resolveFixedTarget.mockResolvedValue(target());
  mocks.thread.resolveTarget.mockResolvedValue(target());
  mocks.thread.isActive.mockReturnValue(false);
  mocks.thread.invoke.mockImplementation(async () => invocation());
  mocks.live.mockReturnValue({});
  mocks.canvas.state = { nodes: [], edges: [] };
});

describe('deliverToWorker', () => {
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
    mocks.thread.hasAcceptedRequest.mockResolvedValue(true);
    expect(await deliverToWorker(record())).toMatchObject({
      kind: 'to_worker',
      delivery: 'new_turn',
    });
    expect(mocks.thread.invoke).not.toHaveBeenCalled();
  });

  it('starts a turn on an idle worker, once per request id', async () => {
    const outcome = await deliverToWorker(record());
    expect(outcome).toMatchObject({ kind: 'to_worker', delivery: 'new_turn' });
    expect(mocks.thread.invoke).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: 'thread-w',
        requestId: 'req-1',
        canvasId: 'space-1',
      }),
    );
  });

  it('does not send again when a turn already carries the request id', async () => {
    mocks.thread.hasAcceptedRequest.mockResolvedValue(true);
    await deliverToWorker(record());
    expect(mocks.thread.invoke).not.toHaveBeenCalled();
    expect(mocks.steer).not.toHaveBeenCalled();
  });

  it('steers the message into a running turn', async () => {
    mocks.thread.isActive.mockReturnValue(true);
    mocks.steer.mockResolvedValue('injected');
    const outcome = await deliverToWorker(record());
    expect(outcome.delivery).toBe('steered');
    expect(mocks.steer).toHaveBeenCalledWith({
      canvasId: 'space-1',
      threadId: 'thread-w',
      text: 'add a column',
    });
    expect(mocks.thread.invoke).not.toHaveBeenCalled();
  });

  it('asks for another worker when the sender may not use the device of this one, instead of failing', async () => {
    const refused = Object.assign(new Error('Device access required'), {
      code: 'DEVICE_ACCESS_REQUIRED',
    });
    mocks.thread.isActive.mockReturnValue(true);
    mocks.steer.mockRejectedValue(refused);
    await expect(deliverToWorker(record())).rejects.toBeInstanceOf(
      WorkerGoneError,
    );
    mocks.thread.isActive.mockReturnValue(false);
    mocks.thread.invoke.mockRejectedValue(refused);
    await expect(deliverToWorker(record())).rejects.toBeInstanceOf(
      WorkerGoneError,
    );
  });

  it('notes the steer only once it is authorized and about to go out', async () => {
    mocks.thread.isActive.mockReturnValue(true);
    const events: string[] = [];
    mocks.steer.mockImplementation(
      async (options: { beforeSend?: () => Promise<void> }) => {
        events.push('authorized');
        await options.beforeSend?.();
        events.push('sent');
        return 'injected';
      },
    );
    await deliverToWorker(record(), {
      beforeSteer: async () => void events.push('noted'),
    });
    expect(events).toEqual(['authorized', 'noted', 'sent']);
  });

  it('notes nothing for a steer that was refused before it could go out', async () => {
    mocks.thread.isActive.mockReturnValue(true);
    const noted = vi.fn();
    mocks.steer.mockRejectedValue(new Error('not your device'));
    await expect(
      deliverToWorker(record(), { beforeSteer: noted }),
    ).rejects.toThrow('not your device');
    expect(noted).not.toHaveBeenCalled();
  });

  it('waits for the turn to end when the agent cannot take it mid-turn', async () => {
    mocks.thread.isActive.mockReturnValue(true);
    mocks.steer.mockResolvedValue('unsupported');
    await expect(deliverToWorker(record())).rejects.toBeInstanceOf(
      DeliveryLater,
    );
    expect(mocks.thread.invoke).not.toHaveBeenCalled();
  });

  it('starts the next turn when the running one ended meanwhile', async () => {
    mocks.thread.isActive.mockReturnValueOnce(true).mockReturnValue(false);
    mocks.steer.mockResolvedValue('not_running');
    const outcome = await deliverToWorker(record());
    expect(outcome.delivery).toBe('new_turn');
    expect(mocks.thread.invoke).toHaveBeenCalled();
  });

  it('never steers a message that carries more than text', async () => {
    mocks.thread.isActive.mockReturnValue(true);
    const withContext = record();
    withContext.body.turn.canvasContext = {
      selectedNodes: [{ id: 'n', type: 'note' } as never],
    };
    await expect(deliverToWorker(withContext)).rejects.toBeInstanceOf(
      DeliveryLater,
    );
    expect(mocks.steer).not.toHaveBeenCalled();
  });

  it('says it woke a worker whose process was reclaimed', async () => {
    mocks.live.mockReturnValue(undefined);
    const outcome = await deliverToWorker(record());
    expect(outcome.delivery).toBe('woken');
  });

  it('says it was the next turn after waiting', async () => {
    const outcome = await deliverToWorker(record({ waited: true }));
    expect(outcome.delivery).toBe('next_turn');
  });

  it('waits when the thread became busy between the check and the send', async () => {
    mocks.thread.invoke.mockRejectedValue(new mocks.AgentThreadBusyError());
    await expect(deliverToWorker(record())).rejects.toBeInstanceOf(
      DeliveryLater,
    );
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
    // Its Agent is not bound yet, so the turn carries the person's own.
    expect(mocks.thread.invoke).toHaveBeenCalledWith(
      expect.objectContaining({
        requestBinding: { kind: 'internal' },
      }),
    );
  });

  it('never steers a message that quotes comments', async () => {
    mocks.thread.isActive.mockReturnValue(true);
    const quoting = record();
    quoting.body.turn.quotedComments = [{ id: 'c' } as never];
    await expect(deliverToWorker(quoting)).rejects.toBeInstanceOf(
      DeliveryLater,
    );
    expect(mocks.steer).not.toHaveBeenCalled();
  });

  it('asks for another worker when this one cannot take drawn input', async () => {
    mocks.thread.invoke.mockRejectedValue(new mocks.InkAgentModeError());
    await expect(deliverToWorker(record())).rejects.toBeInstanceOf(
      WorkerGoneError,
    );
  });

  it('does not call a message delivered when no turn accepted it', async () => {
    mocks.thread.invoke.mockImplementation(async () => ({
      acceptance: Promise.resolve(null),
      events: (async function* () {})(),
    }));
    await expect(deliverToWorker(record())).rejects.toThrow(/accepted/);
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
    expect(mocks.thread.invoke).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: 'thread-new', requestId: 'req-1' }),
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
    mocks.thread.hasAcceptedRequest.mockResolvedValue(true);
    mocks.canvas.state = {
      nodes: [{ id: 'src-1' }],
      edges: [{ source: 'src-1', target: 'node-new' }],
    };
    const again = fresh();
    again.body.sourceNodeIds = ['src-1'];
    await deliverNewWorker(again);
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(mocks.thread.invoke).not.toHaveBeenCalled();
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
