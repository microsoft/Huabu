// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Carrying out a recorded decision: start a worker, or hand the message to
 * one. Each function may run again for the same dispatch, after a failure or
 * a restart, and must reach the same result. A worker node is created under
 * ids the dispatch reserved, edges are looked up before they are added, and
 * the message enters the worker's Inbox under the dispatch's request id, so a
 * repeat finds it there instead of adding a second.
 *
 * The message always goes through the conversation's server Inbox
 * ([agent-inbox.md](../../../../../../docs/architecture/agent-inbox.md)): it
 * waits behind what the Inbox already holds, a Stop that paused the
 * conversation keeps it waiting, and a steer claims it before it is injected.
 * The dispatch is delivered once the Inbox holds the message; the Inbox owns
 * everything after that.
 */

import {
  createId,
  HUABU_AGENT_PROFILE_ID,
  isCanvasIntent,
  type AgentBinding,
  type CanvasNodeId,
  type SpaceDispatchDelivery,
  type SpaceDispatchOutcome,
} from '@huabu/shared';

import { dispatchStore } from './dispatch-store.js';
import { getLogger } from '../../../utils/logger.js';
import { executeOnServer } from '../../canvas/canvas-executor.js';
import { space } from '../../storage/index.js';
import { canvasAcpNamespace } from '../../workspace/paths.js';
import { agenetes } from '../agenetes/drivers.js';
import { agentNodeService } from '../agent-node.service.js';
import { agentThreadService } from '../agent-thread.service.js';
import { buildChatEnvelope } from '../conversation/envelope.js';

import type { DispatchRecord } from './dispatch-store.js';
import type { AgentMode } from '@huabu/shared';

const log = getLogger('space-dispatch-delivery');

/** The worker the router chose is gone; the dispatch starts a new one instead. */
export class WorkerGoneError extends Error {
  constructor(threadId: string) {
    super(`Worker thread ${threadId} is not in this Space`);
    this.name = 'WorkerGoneError';
  }
}

/** The worker's Inbox no longer holds the message and never delivered it: a retry would not change that. */
export class NotDeliveredError extends Error {
  constructor(threadId: string, detail?: string) {
    super(
      `The message was not delivered to ${threadId}${detail ? `: ${detail}` : ''}`,
    );
    this.name = 'NotDeliveredError';
  }
}

function modeFor(binding: AgentBinding): AgentMode {
  return binding.kind === 'internal' ? 'operate' : 'ask';
}

/** The sender may not use the device the worker runs on: a permanent refusal before anything is sent. */
function refusedForDevice(error: unknown): boolean {
  return (
    (error as { code?: unknown } | null)?.code === 'DEVICE_ACCESS_REQUIRED'
  );
}

/**
 * Put the person's message into the Inbox of `threadId`, unless the Inbox
 * already knows this request id. Resolves once it is durably queued (or was
 * already taken); the Inbox runs it from there, so a closed page does not
 * stop it. `unconfirmed` is an Inbox row left in doubt by a stop mid-delivery:
 * the Inbox never resends it.
 */
async function enqueue(
  record: DispatchRecord,
  threadId: string,
  mode: AgentMode,
): Promise<{ unconfirmed: boolean }> {
  const { canvasId, requestId } = record;
  const known = await agentThreadService.messageStatus(
    canvasId,
    threadId,
    requestId,
  );
  if (known.status === 'uncertain') return { unconfirmed: true };
  if (known.status === 'failed' || known.status === 'cancelled')
    throw new NotDeliveredError(threadId, known.error ?? known.status);
  if (known.status !== 'unknown') return { unconfirmed: false };

  // The screenshot comes back from its blob here, once the message is really sent.
  const { turn } = await dispatchStore.fullBody(record);
  const fixedTarget = await agentThreadService.resolveFixedTarget(
    canvasId,
    threadId,
  );
  const agentTarget =
    fixedTarget ?? (await agentThreadService.resolveTarget(canvasId, threadId));
  if (!agentTarget) throw new WorkerGoneError(threadId);
  // A node the person made by hand may not have its Agent bound yet.
  const requestBinding = fixedTarget
    ? undefined
    : (agentTarget.agentBinding ?? record.body.agentBinding);
  const effectiveMode = agentTarget.agentMode ?? mode;
  const binding = await agentThreadService.resolveBinding({
    canvasId,
    threadId,
    requestBinding,
    agentTarget,
    fixedTarget,
  });
  // The Inbox cannot fall back to another worker once it has the message, so a
  // worker that could never run a drawn request is ruled out first.
  if (
    isCanvasIntent(turn.inputKind) &&
    binding.kind === 'internal' &&
    effectiveMode !== 'operate'
  )
    throw new WorkerGoneError(threadId);
  try {
    await agentThreadService.submit(
      {
        threadId,
        requestId,
        canvasId,
        content: turn.content,
        mode: effectiveMode,
        envelope: async () =>
          buildChatEnvelope({
            inputKind: turn.inputKind,
            content: turn.content,
            groundingVisual: turn.groundingVisual,
            inkResources: turn.inkResources,
            selectedNodes: turn.canvasContext?.selectedNodes,
            anchorNodeId: agentTarget.nodeId,
            quotedComments: turn.quotedComments,
            canvasId,
            logger: log,
          }),
        agentTarget,
        fixedTarget,
        requestBinding,
        logger: log,
      },
      'space-assistant',
      { content: turn.content, noWait: true },
    );
  } catch (error) {
    // This worker cannot take this message from this sender, ever: another one must.
    if (refusedForDevice(error)) throw new WorkerGoneError(threadId);
    throw error;
  }
  return { unconfirmed: false };
}

/** Connect the sources the message was about to the new node, skipping edges already there. */
async function connectSources(
  canvasId: string,
  nodeId: string,
  sourceNodeIds: readonly string[],
): Promise<void> {
  if (sourceNodeIds.length === 0) return;
  const canvas = await space(canvasId).read();
  if (!canvas) return;
  const nodeIds = new Set(
    (canvas.state.nodes as { id: string }[]).map((node) => node.id),
  );
  const connected = new Set(
    (canvas.state.edges as { source: string; target: string }[])
      .filter((edge) => edge.target === nodeId)
      .map((edge) => edge.source),
  );
  const edges = [...new Set(sourceNodeIds)]
    .filter((id) => nodeIds.has(id) && !connected.has(id))
    .map((source) => ({
      id: createId('edge'),
      source: source as CanvasNodeId,
      target: nodeId as CanvasNodeId,
    }));
  if (edges.length === 0) return;
  await executeOnServer({
    canvasId,
    commands: [{ type: 'CONNECT_NODES', edges }],
    originator: { source: 'system' },
  });
}

/** Create the worker under the dispatch's reserved ids and send it the message. */
export async function deliverNewWorker(
  record: DispatchRecord,
): Promise<SpaceDispatchOutcome> {
  const { decision, body } = record;
  if (!decision?.nodeId || !decision.threadId)
    throw new Error('A new worker has no reserved ids');
  const binding = body.agentBinding;
  const created = await agentNodeService.create({
    canvasId: record.canvasId,
    profileId:
      binding.kind === 'internal' ? HUABU_AGENT_PROFILE_ID : binding.profileId,
    position: body.placement,
    nodeId: decision.nodeId as CanvasNodeId,
    threadId: decision.threadId,
    agentMode: modeFor(binding),
    ...(decision.title ? { label: decision.title } : {}),
  });
  await connectSources(record.canvasId, created.nodeId, body.sourceNodeIds);
  // Its first message takes the Inbox like every message of a Space's conversation (as an RFS-created Agent's does).
  await enqueue(record, created.threadId, modeFor(binding));
  return {
    kind: 'new_worker',
    nodeId: created.nodeId,
    threadId: created.threadId,
    title: decision.title,
  };
}

/** Whether the message is plain text a running turn can take as a steer. */
function steerable(record: DispatchRecord): boolean {
  const { turn } = record.body;
  return Boolean(
    turn.content.trim() &&
    !record.grounding &&
    !turn.inkResources?.length &&
    !turn.quotedComments?.length &&
    !turn.canvasContext?.selectedNodes.length,
  );
}

/**
 * Hand the message to an existing worker by queueing it in the worker's
 * Inbox, behind what is already there. A text-only message for a worker that
 * is running a turn and whose Inbox is not paused is then steered into that
 * turn by the Inbox, which claims it first; anything else waits for its turn.
 * A reclaimed external worker is woken by that turn.
 */
export async function deliverToWorker(
  record: DispatchRecord,
): Promise<SpaceDispatchOutcome> {
  const threadId = record.decision?.workerThreadId;
  if (!threadId) throw new Error('A hand-over has no worker thread');
  const { canvasId, requestId } = record;
  // Read again now: the worker may have been removed since the decision.
  const target =
    (await agentThreadService.resolveFixedTarget(canvasId, threadId)) ??
    (await agentThreadService.resolveTarget(canvasId, threadId));
  const outcome = (
    delivery: SpaceDispatchDelivery,
    unconfirmed = false,
  ): SpaceDispatchOutcome => ({
    kind: 'to_worker',
    nodeId: target?.nodeId ?? record.decision?.nodeId ?? '',
    threadId,
    title: record.decision?.title || 'Agent',
    delivery,
    ...(unconfirmed ? { unconfirmed } : {}),
  });
  if (!target) {
    // The worker may have taken this very message before its node was deleted:
    // it is then delivered, not undelivered.
    const known = await agentThreadService.messageStatus(
      canvasId,
      threadId,
      requestId,
    );
    if (known.status !== 'unknown') return outcome('new_turn');
    throw new WorkerGoneError(threadId);
  }
  const binding: AgentBinding = target.agentBinding ?? record.body.agentBinding;
  const namespace = canvasAcpNamespace(canvasId);
  const asleep =
    binding.kind === 'external' && !agenetes.get(threadId, namespace);
  const before = await agentThreadService.inbox.store.snapshot(
    canvasId,
    threadId,
  );
  const behind =
    before.paused ||
    agentThreadService.isActive(threadId, canvasId) ||
    before.messages.some((message) => message.id !== requestId);

  const { unconfirmed } = await enqueue(record, threadId, modeFor(binding));
  if (unconfirmed) return outcome('steered', true);

  // Only a worker that is running a turn can take a steer, and a Stop that
  // paused the conversation is not undone by a message.
  if (
    !before.paused &&
    !asleep &&
    steerable(record) &&
    agentThreadService.isActive(threadId, canvasId)
  ) {
    // The Inbox claims the message before it injects it. One it could not
    // confirm stays in doubt and is never resent; a refusal leaves it waiting.
    const { outcome: steered } = await agentThreadService.inbox.steer(
      canvasId,
      threadId,
      requestId,
    );
    if (steered === 'injected') return outcome('steered');
    if (steered === 'uncertain') return outcome('steered', true);
    return outcome('next_turn');
  }
  return outcome(asleep ? 'woken' : behind ? 'next_turn' : 'new_turn');
}
