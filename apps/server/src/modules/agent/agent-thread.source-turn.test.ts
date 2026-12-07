// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * The turn an Agent's Space write names on the nodes it makes.
 *
 * The write goes through the real executor, the turn runs on the real
 * mounted Agenetes, and the executor's turn provider is the one the thread
 * service installs on its own singleton: only the model is replaced, by a
 * script that holds the turn open. The script does what the runtime's handle
 * does around a turn, on the same durable stores: it records the turn's
 * start when the turn begins and folds it when it ends. What matters is that
 * the id recorded while the turn is still running is the id the
 * conversation's history keeps for it once it is folded, because that is
 * what the page looks for.
 */

import { describe, expect, it, vi } from 'vitest';

import { createId } from '@huabu/shared';
import { readAgentSources } from '@huabu/shared/canvas-engine';

const mocks = vi.hoisted(() => ({
  runAgent: vi.fn(),
}));

vi.mock('./space-instruction-frames.js', async (actual) => ({
  ...(await actual<typeof SpaceInstructionFrames>()),
  resolveSpacePrompt: vi.fn().mockResolvedValue({
    markdown: '<space_prompt>Collected now</space_prompt>',
    diagnostics: {
      includedFrameIds: [],
      includedNodeIds: [],
      omittedUnsupportedIds: [],
      omittedEmptyTextIds: [],
      omittedMissingIds: [],
      omittedBudgetNodeIds: [],
      truncatedNoteIds: [],
      truncated: false,
    },
  }),
}));

vi.mock('./agent.service.js', async (actual) => ({
  ...(await actual<typeof AgentService>()),
  runAgent: mocks.runAgent,
}));

import {
  conversationEventLogStore,
  conversationTurnStore,
} from './agenetes/conversation-stores.js';
import { agenetes } from './agenetes/drivers.js';
import { createChatSubmission } from './agenetes/handle.js';
import { buildHuabuPiWorkloadSpec } from './agenetes/pi-driver.js';
import { agentThreadService } from './agent-thread.service.js';
import { executeOnServer } from '../canvas/canvas-executor.js';
import { createSpace, space } from '../storage/index.js';
import {
  mountTestWorkspace,
  type MountedTestStorage,
} from '../storage/testing.js';
import { canvasAcpNamespace } from '../workspace/paths.js';

import type * as AgentService from './agent.service.js';
import type { ChatEnvelope } from './conversation/envelope.js';
import type * as SpaceInstructionFrames from './space-instruction-frames.js';
import type { CanvasCommand } from '@huabu/shared';
import type { CanvasNode } from '@huabu/shared/canvas-engine';
import type { FastifyBaseLogger } from 'fastify';

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  trace: vi.fn(),
  silent: vi.fn(),
  child: vi.fn(),
  level: 'info',
} as unknown as FastifyBaseLogger;

const ENVELOPE: ChatEnvelope = {
  user: { text: 'Write a note', attachments: [] },
  skills: { invokedIds: [], resolved: [] },
  focus: {
    selection: {
      refs: [],
      selectedIds: [],
      imageAttachments: [],
      snapshotAttachments: [],
    },
  },
};

const createNote = (label: string): CanvasCommand =>
  ({
    type: 'CREATE_NODES',
    nodes: [
      {
        nodeType: 'note',
        data: { label, content: `# ${label}` },
        position: { x: 400, y: 0 },
      },
    ],
  }) as unknown as CanvasCommand;

async function mountSpace(): Promise<{
  mounted: MountedTestStorage;
  canvasId: string;
  threadId: string;
}> {
  const mounted = await mountTestWorkspace(
    { structured: { kind: 'disk' }, blobs: { kind: 'disk' } },
    'agent-thread-source-turn-',
  );
  const canvasId = createId('canvas');
  const created = await createSpace(canvasId, 'Source turn');
  if (!created.ok) throw new Error('Space creation failed');
  const threadId = createId('thread');
  const nodeId = createId('node');
  const agentNode: CanvasNode = {
    id: nodeId,
    type: 'question',
    position: { x: 0, y: 0 },
    data: {
      threadId,
      agentBinding: { kind: 'internal' },
      bindingState: 'editing',
    },
  };
  await space(canvasId).write({
    expectedVersion: 0,
    nextRecord: {
      ...created.record,
      version: 1,
      state: { nodes: [agentNode], edges: [] },
    },
    nodeMutations: [
      {
        kind: 'put',
        nodeId,
        record: { nodeId, type: 'question', label: 'Agent', content: '' },
        authoritativeInsert: true,
      },
    ],
  });
  return { mounted, canvasId, threadId };
}

/** The stored sources of every node but the Agent Node, in creation order. */
async function createdSources(canvasId: string) {
  const nodes = ((await space(canvasId).read())?.state.nodes ??
    []) as CanvasNode[];
  return nodes
    .filter((node) => node.type !== 'question')
    .map((node) => readAgentSources(node.data as Record<string, unknown>));
}

/**
 * Run one turn the script holds open: it is recorded as begun, the Agent
 * speaks, and it stays open until `end` is called, which folds it.
 */
async function holdTurn(options: {
  canvasId: string;
  threadId: string;
  requestId: string;
  seq: number;
}) {
  const { canvasId, threadId, requestId, seq } = options;
  const namespace = canvasAcpNamespace(canvasId);
  const submission = createChatSubmission({ ...ENVELOPE, requestId });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  mocks.runAgent.mockReset().mockImplementation(async function* (run: {
    onTurnStarted?: () => void;
  }) {
    await conversationEventLogStore.appendTurnStart(
      namespace,
      threadId,
      submission,
    );
    run.onTurnStarted?.();
    yield { type: 'text_delta', data: { content: 'Working on it' } };
    await gate;
    yield { type: 'done', data: { message: 'Done' } };
    return [];
  });
  const invocation = await agentThreadService.invoke({
    threadId,
    canvasId,
    requestId,
    content: 'Write a note',
    mode: 'ask',
    envelope: ENVELOPE,
    logger,
  });
  const drained = (async () => {
    for await (const _event of invocation.events) {
      // Run the turn to its end.
    }
  })();
  await invocation.acceptance;
  return {
    async end() {
      release();
      await drained;
      await conversationTurnStore.append(namespace, threadId, {
        turn: { request: submission, transcript: [] },
        seqStart: seq,
        seqEnd: seq,
      });
    },
  };
}

describe('the turn an Agent write names', () => {
  it('is the id the history keeps for the turn once it is folded', async () => {
    const { mounted, canvasId, threadId } = await mountSpace();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const namespace = canvasAcpNamespace(canvasId);
    const submission = createChatSubmission({
      ...ENVELOPE,
      requestId: 'request-source-turn',
    });
    mocks.runAgent.mockReset().mockImplementation(async function* (options: {
      onTurnStarted?: () => void;
    }) {
      // The turn begins and is recorded, the Agent speaks, and then holds
      // the turn open while it works.
      await conversationEventLogStore.appendTurnStart(
        namespace,
        threadId,
        submission,
      );
      options.onTurnStarted?.();
      yield { type: 'text_delta', data: { content: 'Working on it' } };
      await gate;
      yield { type: 'done', data: { message: 'Done' } };
      return [];
    });
    try {
      const invocation = await agentThreadService.invoke({
        threadId,
        canvasId,
        requestId: 'request-source-turn',
        content: 'Write a note',
        mode: 'ask',
        envelope: ENVELOPE,
        logger,
      });
      const drained = (async () => {
        for await (const _event of invocation.events) {
          // Run the turn to its end.
        }
      })();
      await invocation.acceptance;

      // The Agent writes twice while its turn is still running.
      for (const label of ['First', 'Second'])
        await executeOnServer({
          canvasId,
          commands: [createNote(label)],
          originator: { source: 'agent', threadId },
          publish: false,
        });
      const running = await createdSources(canvasId);

      // What the history shows of the turn while it runs.
      const inFlight = await agenetes.historyPage(namespace, threadId, {
        limit: 5,
        withTail: true,
      });
      const inFlightGroup = inFlight.groups[inFlight.groups.length - 1];
      expect(inFlightGroup?.isActive).toBe(true);

      release();
      await drained;
      // The runtime folds the turn once it ends.
      await conversationTurnStore.append(namespace, threadId, {
        turn: { request: submission, transcript: [] },
        seqStart: 1,
        seqEnd: 1,
      });
      const folded = await agenetes.historyPage(namespace, threadId, {
        limit: 5,
        withTail: false,
      });
      const lastGroup = folded.groups[folded.groups.length - 1];

      expect(lastGroup).toBeDefined();
      // The id the history gave the turn in flight is the one it keeps.
      expect(inFlightGroup?.id).toBe(lastGroup?.id);
      expect(running[0]?.[0]).toMatchObject({
        threadId,
        kind: 'create',
        turn: lastGroup?.id,
      });
      expect(running[1]?.[0]?.turn).toBe(lastGroup?.id);

      // Between turns nothing runs, so a write names no turn.
      await executeOnServer({
        canvasId,
        commands: [createNote('Idle')],
        originator: { source: 'agent', threadId },
        publish: false,
      });
      const idle = (await createdSources(canvasId))[2]?.[0];
      expect(idle).toMatchObject({ threadId, kind: 'create' });
      expect(idle?.turn).toBeUndefined();
    } finally {
      release();
      await agenetes.close(threadId);
      await mounted.close();
    }
  });

  it('is read once for a run, not once per write', async () => {
    const { mounted, canvasId, threadId } = await mountSpace();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    mocks.runAgent.mockReset().mockImplementation(async function* (options: {
      onTurnStarted?: () => void;
    }) {
      // The turn begins, the Agent speaks, and then holds the turn open
      // while it works.
      options.onTurnStarted?.();
      yield { type: 'text_delta', data: { content: 'Working on it' } };
      await gate;
      yield { type: 'done', data: { message: 'Done' } };
      return [];
    });
    const read = vi.spyOn(agenetes, 'historyPage');
    try {
      const invocation = await agentThreadService.invoke({
        threadId,
        canvasId,
        content: 'Write notes',
        mode: 'ask',
        envelope: ENVELOPE,
        logger,
      });
      const drained = (async () => {
        for await (const _event of invocation.events) {
          // Run the turn to its end.
        }
      })();
      await invocation.acceptance;
      read.mockClear();

      for (const label of ['A', 'B', 'C'])
        await executeOnServer({
          canvasId,
          commands: [createNote(label)],
          originator: { source: 'agent', threadId },
          publish: false,
        });

      expect(read).toHaveBeenCalledTimes(1);
      release();
      await drained;
    } finally {
      release();
      read.mockRestore();
      await agenetes.close(threadId);
      await mounted.close();
    }
  });

  it('is not waited for by a write that arrives before the turn has begun', async () => {
    const { mounted, canvasId, threadId } = await mountSpace();
    let begin!: () => void;
    const beginning = new Promise<void>((resolve) => (begin = resolve));
    mocks.runAgent.mockReset().mockImplementation(async function* (options: {
      onTurnStarted?: () => void;
    }) {
      await beginning;
      options.onTurnStarted?.();
      yield { type: 'done', data: { message: 'Done' } };
      return [];
    });
    try {
      const invocation = await agentThreadService.invoke({
        threadId,
        canvasId,
        content: 'Write a note',
        mode: 'ask',
        envelope: ENVELOPE,
        logger,
      });
      const drained = (async () => {
        for await (const _event of invocation.events) {
          // Run the turn to its end.
        }
      })();

      // The run exists but its turn has not begun: the write goes through,
      // and names no turn.
      await executeOnServer({
        canvasId,
        commands: [createNote('Early')],
        originator: { source: 'agent', threadId },
        publish: false,
      });
      const early = (await createdSources(canvasId))[0]?.[0];
      expect(early).toMatchObject({ threadId, kind: 'create' });
      expect(early?.turn).toBeUndefined();

      begin();
      await drained;
    } finally {
      begin();
      await agenetes.close(threadId);
      await mounted.close();
    }
  });

  it('is read again by the next write when a read failed, and again for each run', async () => {
    const { mounted, canvasId, threadId } = await mountSpace();
    const read = vi.spyOn(agenetes, 'historyPage');
    const write = (label: string) =>
      executeOnServer({
        canvasId,
        commands: [createNote(label)],
        originator: { source: 'agent', threadId },
        publish: false,
      });
    try {
      const first = await holdTurn({
        canvasId,
        threadId,
        requestId: 'request-one',
        seq: 1,
      });
      read.mockClear();
      read.mockRejectedValueOnce(new Error('History unavailable'));
      // The read fails: that write names no turn and is not refused; the
      // run's next write reads again and names it.
      await write('Unread');
      await write('Read');
      await write('Cached');
      expect(read).toHaveBeenCalledTimes(2);
      await first.end();

      // A conversation that has history has its execution record, which the
      // real runtime writes with the first turn.
      await agenetes.create(
        buildHuabuPiWorkloadSpec({
          kind: 'internal',
          workloadType: 'Deployment',
          threadId,
          namespace: canvasAcpNamespace(canvasId),
          canvasId,
          systemPrompt: 'Test',
          toolNames: [],
          initialMessages: [],
          maxIterations: 1,
          toolExecution: 'sequential',
        }),
      );

      // The next run is a new turn under its own id, read afresh.
      const second = await holdTurn({
        canvasId,
        threadId,
        requestId: 'request-two',
        seq: 2,
      });
      read.mockClear();
      await write('Next');
      await write('Next again');
      expect(read).toHaveBeenCalledTimes(1);
      await second.end();

      const [unread, again, cached, next] = (
        await createdSources(canvasId)
      ).map((sources) => sources[0]?.turn);
      expect(unread).toBeUndefined();
      expect(again).toBeDefined();
      expect(cached).toBe(again);
      expect(next).toBeDefined();
      expect(next).not.toBe(again);
    } finally {
      read.mockRestore();
      await agenetes.close(threadId);
      await mounted.close();
    }
  });
});
