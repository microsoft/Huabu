// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Carrying out a recorded decision: start a worker, or hand the message to
 * one. Each function may run again for the same dispatch, after a failure or
 * a restart, and must reach the same result: it asks the Space and the
 * worker's thread what already happened before it does anything. A worker
 * node is created under ids the dispatch reserved, edges are looked up before
 * they are added, and a turn is started only when none carries the request id.
 */

import {
  createId,
  HUABU_AGENT_PROFILE_ID,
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
import { steerThread } from '../acp/steer.js';
import { agenetes } from '../agenetes/drivers.js';
import { agentNodeService } from '../agent-node.service.js';
import {
  AgentThreadBusyError,
  agentThreadService,
} from '../agent-thread.service.js';
import { buildChatEnvelope } from '../conversation/envelope.js';
import { InkAgentModeError } from '../ink-response.js';

import type { DispatchRecord } from './dispatch-store.js';
import type { AgentThreadInvocation } from '../agent-thread.service.js';
import type { AgentMode } from '@huabu/shared';

const log = getLogger('space-dispatch-delivery');

/** The target cannot take the message now; try again shortly, not counted as a failure. */
export class DeliveryLater extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeliveryLater';
  }
}

/** The worker the router chose is gone; the dispatch starts a new one instead. */
export class WorkerGoneError extends Error {
  constructor(threadId: string) {
    super(`Worker thread ${threadId} is not in this Space`);
    this.name = 'WorkerGoneError';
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

async function drain(invocation: AgentThreadInvocation): Promise<void> {
  for await (const _event of invocation.events) {
    // Agenetes and AgentThreadService own event persistence and lifecycle.
  }
}

/**
 * Begin a turn carrying the person's message on `threadId`, unless a turn
 * already carries this request id. Resolves once the turn start is durable;
 * the turn itself runs on in the background, so a closed page does not stop it.
 */
async function startTurn(
  record: DispatchRecord,
  threadId: string,
  mode: AgentMode,
): Promise<'started' | 'already'> {
  const { canvasId, requestId } = record;
  // The screenshot comes back from its blob here, once a turn is really started.
  const { turn } = await dispatchStore.fullBody(record);
  if (
    await agentThreadService.hasAcceptedRequest(canvasId, threadId, requestId)
  )
    return 'already';
  const fixedTarget = await agentThreadService.resolveFixedTarget(
    canvasId,
    threadId,
  );
  const agentTarget =
    fixedTarget ?? (await agentThreadService.resolveTarget(canvasId, threadId));
  if (!agentTarget) throw new WorkerGoneError(threadId);
  const controller = new AbortController();
  let invocation: AgentThreadInvocation;
  try {
    invocation = await agentThreadService.invoke({
      threadId,
      requestId,
      canvasId,
      content: turn.content,
      mode: agentTarget.agentMode ?? mode,
      envelope: async () => ({
        ...(await buildChatEnvelope({
          inputKind: turn.inputKind,
          content: turn.content,
          groundingVisual: turn.groundingVisual,
          inkResources: turn.inkResources,
          selectedNodes: turn.canvasContext?.selectedNodes,
          anchorNodeId: agentTarget.nodeId,
          quotedComments: turn.quotedComments,
          canvasId,
          logger: log,
          signal: controller.signal,
        })),
        requestId,
      }),
      agentTarget,
      fixedTarget,
      // A node the person made by hand may not have its Agent bound yet.
      ...(fixedTarget
        ? {}
        : {
            requestBinding:
              agentTarget.agentBinding ?? record.body.agentBinding,
          }),
      signal: controller.signal,
      logger: log,
    });
  } catch (error) {
    if (error instanceof AgentThreadBusyError)
      throw new DeliveryLater('The worker is still running a turn');
    // This worker cannot take this kind of input (a built-in Chat node and a drawn request): another one must.
    if (error instanceof InkAgentModeError || refusedForDevice(error))
      throw new WorkerGoneError(threadId);
    throw error;
  }
  // The turn begins when its events are read, so reading starts first and the
  // dispatch waits only for the turn start to be durable.
  void drain(invocation).catch((error: unknown) => {
    log.error({ error, canvasId, threadId }, 'Dispatched turn failed');
  });
  // Without a durable turn start nothing carries the message: it is not delivered.
  if (!(await invocation.acceptance))
    throw new Error('The turn ended before it accepted the message');
  return 'started';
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
  await startTurn(record, created.threadId, modeFor(binding));
  return {
    kind: 'new_worker',
    nodeId: created.nodeId,
    threadId: created.threadId,
    title: decision.title,
  };
}

/**
 * Hand the message to an existing worker. A running turn takes it as a
 * steered message when the agent can; otherwise it waits for the turn to end
 * and starts the next one. A finished worker starts a new turn, and a
 * reclaimed external worker is woken by that turn.
 */
export async function deliverToWorker(
  record: DispatchRecord,
  hooks: {
    beforeSteer?: () => Promise<void>;
    steerRefused?: () => Promise<void>;
  } = {},
): Promise<SpaceDispatchOutcome> {
  const threadId = record.decision?.workerThreadId;
  if (!threadId) throw new Error('A hand-over has no worker thread');
  const { canvasId, requestId } = record;
  // Read again now: the worker may have been removed since the decision.
  const target =
    (await agentThreadService.resolveFixedTarget(canvasId, threadId)) ??
    (await agentThreadService.resolveTarget(canvasId, threadId));
  if (!target) {
    // The worker may have taken this very message before its node was
    // deleted and the Server stopped: it is then delivered, not undelivered.
    if (
      await agentThreadService.hasAcceptedRequest(canvasId, threadId, requestId)
    )
      return {
        kind: 'to_worker',
        nodeId: record.decision?.nodeId ?? '',
        threadId,
        title: record.decision?.title || 'Agent',
        delivery: 'new_turn',
      };
    throw new WorkerGoneError(threadId);
  }
  const binding: AgentBinding = target.agentBinding ?? record.body.agentBinding;
  const outcome = (delivery: SpaceDispatchDelivery): SpaceDispatchOutcome => ({
    kind: 'to_worker',
    nodeId: target.nodeId,
    threadId,
    title: record.decision?.title || 'Agent',
    delivery,
  });
  if (
    await agentThreadService.hasAcceptedRequest(canvasId, threadId, requestId)
  )
    return outcome('new_turn');

  const message = record.body.turn.content.trim();
  if (agentThreadService.isActive(threadId, canvasId)) {
    // A steered message carries text only; a turn with ink or a selection waits.
    const plain =
      message &&
      !record.grounding &&
      !record.body.turn.inkResources?.length &&
      !record.body.turn.quotedComments?.length &&
      !record.body.turn.canvasContext?.selectedNodes.length;
    if (plain) {
      // Noted just before it is sent, and only then: a steered message cannot
      // be looked up once it is sent, and a refused or impossible steer is not.
      const result = await steerThread({
        canvasId,
        threadId,
        text: message,
        beforeSend: hooks.beforeSteer,
      }).catch((error: unknown) => {
        // A worker on another person's device cannot take this message from
        // this sender, ever: another one must.
        if (refusedForDevice(error)) throw new WorkerGoneError(threadId);
        throw error;
      });
      if (result === 'injected') return outcome('steered');
      // The agent did not take it: nothing was sent.
      await hooks.steerRefused?.();
    }
    if (agentThreadService.isActive(threadId, canvasId))
      throw new DeliveryLater(
        'The worker is running a turn that cannot take it',
      );
  }
  const asleep =
    binding.kind === 'external' &&
    !agenetes.get(threadId, canvasAcpNamespace(canvasId));
  await startTurn(record, threadId, modeFor(binding));
  return outcome(asleep ? 'woken' : record.waited ? 'next_turn' : 'new_turn');
}
