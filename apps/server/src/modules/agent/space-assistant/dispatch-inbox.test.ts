// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * A hand-over to an existing worker, against the real server Inbox: it queues
 * behind what the Inbox holds, a Stop's pause is not lifted, and a steer claims
 * the message before it is injected.
 */

import fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { deliverToWorker } from './dispatch-delivery.js';
import {
  getStructuredStore,
  getWorkspaceRepository,
} from '../../storage/index.js';
import { mountTestWorkspace } from '../../storage/testing.js';
import { getWorkspaceHandle } from '../../workspace.js';
import { agentThreadService } from '../agent-thread.service.js';

import type { DispatchRecord } from './dispatch-store.js';
import type { MountedTestStorage } from '../../storage/testing.js';
import type * as HostEventsModule from '../acp/turn-host-events.js';
import type * as DriversModule from '../agenetes/drivers.js';
import type { AgentThreadInvocationOptions } from '../agent-thread.service.js';
import type { AgentStreamEvent } from '@huabu/shared';

const steering = vi.hoisted(() => ({ control: vi.fn(), begin: vi.fn() }));
vi.mock('../agenetes/drivers.js', async (original) => {
  const actual = await original<typeof DriversModule>();
  return {
    ...actual,
    agenetes: Object.assign(actual.agenetes, {
      get: () => ({ control: steering.control }),
      record: async () => null,
    }),
  };
});
vi.mock('../acp/turn-host-events.js', async (original) => ({
  ...(await original<typeof HostEventsModule>()),
  beginTurnSteer: steering.begin,
}));
vi.mock('../conversation/envelope.js', () => ({
  buildChatEnvelope: async () => ({
    user: { text: 'hello', attachments: [] },
    skills: { invokedIds: [], resolved: [] },
    focus: {
      selection: {
        refs: [],
        selectedIds: [],
        imageAttachments: [],
        snapshotAttachments: [],
      },
    },
  }),
}));

const log = fastify().log;
const inbox = agentThreadService.inbox;
let mounted: MountedTestStorage;

const record = (over: Partial<DispatchRecord['body']['turn']> = {}) =>
  ({
    requestId: 'assistant-1',
    canvasId: 'canvas-inbox',
    workspaceId: 'w',
    owner: null,
    body: {
      requestId: 'assistant-1',
      canvasId: 'canvas-inbox',
      turn: { content: 'add a column', ...over },
      placement: { x: 0, y: 0 },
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
      workerThreadId: 'thread-a',
      title: 'Chart',
      nodeId: null,
      threadId: null,
    },
  }) as DispatchRecord;

/** A user's own message, already in the worker's Inbox. */
function earlier(id: string): AgentThreadInvocationOptions {
  return {
    threadId: 'thread-a',
    canvasId: 'canvas-inbox',
    requestId: id,
    content: id,
    mode: 'operate',
    logger: log,
    envelope: {
      user: { text: id, attachments: [] },
      skills: { invokedIds: [], resolved: [] },
      focus: {
        selection: {
          refs: [],
          selectedIds: [],
          imageAttachments: [],
          snapshotAttachments: [],
        },
      },
    },
  };
}

function runs() {
  return vi
    .spyOn(agentThreadService, 'invoke')
    .mockImplementation(async (input) => ({
      binding: { kind: 'external', profileId: 'claude', alias: 'Claude' },
      fixedTarget: null,
      signal: new AbortController().signal,
      acceptance: Promise.resolve({
        threadId: input.threadId,
        turnStartSeq: 1,
      }),
      dispose: async () => {},
      events: (async function* (): AsyncGenerator<AgentStreamEvent, void> {
        yield { type: 'done', data: { message: 'Done' } };
      })(),
    }));
}

const waiting = async () =>
  (await inbox.store.snapshot('canvas-inbox', 'thread-a')).messages.map(
    (message) => message.id,
  );

beforeEach(async () => {
  mounted = await mountTestWorkspace(
    { structured: { kind: 'disk' }, blobs: { kind: 'disk' } },
    'dispatch-inbox-',
  );
  await getStructuredStore()
    .spaces()
    .create({ canvasId: 'canvas-inbox', title: 'Inbox' });
  vi.spyOn(getWorkspaceRepository(), 'list').mockResolvedValue([
    getWorkspaceHandle()!,
  ]);
  const binding = {
    kind: 'external' as const,
    profileId: 'claude',
    alias: 'Claude',
  };
  const target = {
    nodeId: 'node-a',
    threadId: 'thread-a',
    agentBinding: binding,
    agentMode: 'ask' as const,
  };
  vi.spyOn(agentThreadService, 'resolveFixedTarget').mockResolvedValue(
    target as never,
  );
  vi.spyOn(agentThreadService, 'resolveBinding').mockResolvedValue(binding);
  vi.spyOn(agentThreadService, 'resolveExternalTarget').mockResolvedValue({
    binding,
    fixedTarget: null,
  });
  inbox.configure(
    { provider: 'local', challenge: '', authenticate: async () => null },
    log,
  );
  // The consumer is restarted for each test: `close` in afterEach stops it for good.
  await inbox.start();
  steering.control.mockReset();
  steering.begin.mockReset();
});

afterEach(async () => {
  await inbox.close();
  vi.restoreAllMocks();
  await mounted.close();
});

describe('a hand-over through the worker Inbox', () => {
  it('queues behind the messages the Inbox already holds, and runs after them', async () => {
    const isActive = vi
      .spyOn(agentThreadService, 'isActive')
      .mockReturnValue(true);
    const invoke = runs();
    await agentThreadService.submit(earlier('user-1'), 'chat', {
      content: 'user-1',
      noWait: true,
    });
    await agentThreadService.submit(earlier('user-2'), 'rfs', {
      content: 'user-2',
      noWait: true,
    });

    // More than text, so it is not steered into the running turn.
    const outcome = await deliverToWorker(
      record({ canvasContext: { selectedNodes: [{ id: 'n' } as never] } }),
    );
    expect(outcome.delivery).toBe('next_turn');
    expect(await waiting()).toEqual(['user-1', 'user-2', 'assistant-1']);
    expect(invoke).not.toHaveBeenCalled();

    isActive.mockReturnValue(false);
    inbox.kick('canvas-inbox', 'thread-a', log);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(3));
    expect(invoke.mock.calls.map(([input]) => input.requestId)).toEqual([
      'user-1',
      'user-2',
      'assistant-1',
    ]);
  });

  it('does not start a turn while a Stop keeps the conversation paused', async () => {
    vi.spyOn(agentThreadService, 'isActive').mockReturnValue(false);
    const invoke = runs();
    await inbox.pauseForStop('canvas-inbox', 'thread-a');

    const outcome = await deliverToWorker(record());
    expect(outcome.delivery).toBe('next_turn');
    expect(invoke).not.toHaveBeenCalled();
    expect(
      await inbox.store.snapshot('canvas-inbox', 'thread-a'),
    ).toMatchObject({
      paused: true,
      messages: [{ id: 'assistant-1', status: 'pending' }],
    });

    // Only a deliberate Resume lets it go.
    await inbox.store.pause('canvas-inbox', 'thread-a', false);
    inbox.kick('canvas-inbox', 'thread-a', log);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
  });

  it('does not steer into a turn while a Stop keeps the conversation paused', async () => {
    vi.spyOn(agentThreadService, 'isActive').mockReturnValue(true);
    await inbox.pauseForStop('canvas-inbox', 'thread-a');
    expect((await deliverToWorker(record())).delivery).toBe('next_turn');
    expect(steering.control).not.toHaveBeenCalled();
    expect(await waiting()).toEqual(['assistant-1']);
  });

  it('claims the message before injecting it into the running turn', async () => {
    vi.spyOn(agentThreadService, 'isActive').mockReturnValue(true);
    const invoke = runs();
    const lease = { record: vi.fn(), release: vi.fn() };
    steering.begin.mockReturnValue(lease);
    const statusWhenInjected: unknown[] = [];
    steering.control.mockImplementation(async () => {
      statusWhenInjected.push(
        (await inbox.store.get('canvas-inbox', 'thread-a', 'assistant-1'))
          ?.status,
      );
      return { ok: true };
    });

    const outcome = await deliverToWorker(record());
    expect(outcome.delivery).toBe('steered');
    // Claimed (dispatching), so ordinary consumption could not take it first.
    expect(statusWhenInjected).toEqual(['dispatching']);
    expect(lease.record).toHaveBeenCalledWith({
      type: 'user_steer',
      data: { content: 'add a column' },
    });
    expect(invoke).not.toHaveBeenCalled();
    expect(await waiting()).toEqual([]);
  });

  it('sends nothing twice when the dispatch runs again', async () => {
    vi.spyOn(agentThreadService, 'isActive').mockReturnValue(true);
    await deliverToWorker(
      record({ canvasContext: { selectedNodes: [{ id: 'n' } as never] } }),
    );
    await deliverToWorker(
      record({ canvasContext: { selectedNodes: [{ id: 'n' } as never] } }),
    );
    expect(await waiting()).toEqual(['assistant-1']);
  });
});
