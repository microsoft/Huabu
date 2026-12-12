// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { createId, type SpaceDispatchView } from '@huabu/shared';
import {
  getAbsolutePosition,
  getNodeDefaultSize,
} from '@huabu/shared/canvas-engine';

import { submitSpaceDispatch, watchSpaceDispatch } from '@/api/spaceAssistant';
import { toast } from '@/components/Common/Toast';
import { computeAdjacentNodePlacement } from '@/components/Nodes/nodePlacement';
import { i18n } from '@/i18n';
import useCanvasStore from '@/store/canvasStore';
import {
  IMPORT_PLACEHOLDER_ID_PREFIX,
  useImportPlaceholderStore,
} from '@/store/importPlaceholderStore';
import { saveSpaceForSubmission } from '@/store/spaceDocumentStore';
import { getMountedCanvasViewportCenter } from '@/utils/canvasViewport';

import type {
  AgentBinding,
  SpaceAssistantTurn,
  SpaceDispatchBody,
} from '@huabu/shared';
import type { NestableNode } from '@huabu/shared/canvas-engine';

/** After this long the card says the assistant is slow. */
const SLOW_AFTER_MS = 4_000;
/** A new node that has not arrived by now no longer needs a card standing in for it. */
const NODE_WAIT_MS = 10_000;
const WATCH_RETRIES = 3;

type Rect = { x: number; y: number; width: number; height: number };

/** Where a message that names no area is placed from: its first node, else the centre of the view. */
function placementSource(canvasId: string, nodeIds: readonly string[]): Rect {
  const canvas = useCanvasStore.getState();
  const node =
    canvas.canvasId === canvasId
      ? canvas.nodes.find((item) => item.id === nodeIds[0])
      : undefined;
  if (node) {
    const size = getNodeDefaultSize(node.type ?? 'question');
    // A node inside a Frame is placed relative to the Frame; the new node is not.
    const at =
      getAbsolutePosition(canvas.nodes as NestableNode[], node.id) ??
      node.position;
    return {
      x: at.x,
      y: at.y,
      width: node.measured?.width ?? node.width ?? size.width ?? 200,
      height: node.measured?.height ?? node.height ?? size.height ?? 100,
    };
  }
  const centre = getMountedCanvasViewportCenter(canvas) ?? { x: 0, y: 0 };
  return { ...centre, width: 0, height: 0 };
}

/**
 * The request id of a submission that may be sent again after an answer was
 * lost: the same for an unchanged submission (`key` describes all of it), a new
 * one as soon as anything in it changed.
 */
export function retainedRequestId(
  held: { key: string; id: string } | null | undefined,
  key: string,
): { key: string; id: string } {
  return held?.key === key ? held : { key, id: createId('request') };
}

export interface SpaceAssistantSend {
  canvasId: string;
  turn: SpaceAssistantTurn;
  /**
   * What the message is about: the new node goes below it, and is connected to
   * its nodes. Without it the node goes where the person is looking: below the
   * first source node, else at the nearest free place to the centre of the view.
   */
  source?: Rect;
  sourceNodeIds: string[];
  /** The Agent that starts a new worker. */
  agentBinding: AgentBinding;
  /** Kept by a caller that may send the same message again, so the Server sees one dispatch. */
  requestId?: string;
}

function phaseText(phase: SpaceDispatchView['phase']): string | undefined {
  if (phase === 'starting') return i18n.t('spaceAssistant.starting');
  if (phase === 'compacting') return i18n.t('spaceAssistant.compacting');
  return undefined;
}

function canvasHasNode(canvasId: string, nodeId: string): boolean {
  const canvas = useCanvasStore.getState();
  return (
    canvas.canvasId === canvasId &&
    canvas.nodes.some((node) => node.id === nodeId)
  );
}

/** Resolve once the node is in this tab's canvas, or after `NODE_WAIT_MS`. */
function waitForNode(canvasId: string, nodeId: string): Promise<void> {
  return new Promise((resolve) => {
    if (canvasHasNode(canvasId, nodeId)) return resolve();
    const finish = () => {
      clearTimeout(timer);
      unsubscribe();
      resolve();
    };
    const unsubscribe = useCanvasStore.subscribe(() => {
      if (canvasHasNode(canvasId, nodeId)) finish();
    });
    const timer = setTimeout(finish, NODE_WAIT_MS);
  });
}

/**
 * Send one message to the Space Assistant and show where it goes.
 *
 * The card appears in the same frame as the send; the Server decides, creates
 * the node or hands the message over, and keeps going if this page closes. The
 * card is replaced by the real node in the frame the node arrives, so nothing
 * blinks between the two.
 *
 * Resolves `true` once the Server accepted the message.
 */
export async function sendToSpaceAssistant(
  send: SpaceAssistantSend,
): Promise<boolean> {
  const { canvasId } = send;
  const requestId = send.requestId ?? createId('request');
  const cardId = `${IMPORT_PLACEHOLDER_ID_PREFIX}space-${requestId}`;
  const size = getNodeDefaultSize('question');
  const placement = computeAdjacentNodePlacement({
    nodes: useCanvasStore.getState().nodes as NestableNode[],
    source: send.source ?? placementSource(canvasId, send.sourceNodeIds),
    nodeType: 'question',
    side: 'bottom',
  });
  const cards = useImportPlaceholderStore.getState();
  cards.show({
    id: cardId,
    canvasId,
    nodeType: 'question',
    name: '',
    status: i18n.t('spaceAssistant.arranging'),
    x: placement.x,
    y: placement.y,
    width: size.width || 200,
    height: size.height || 100,
  });
  let slowShown = false;
  const say = (status: string) =>
    useImportPlaceholderStore.getState().update(cardId, { status });
  const slow = setTimeout(() => {
    slowShown = true;
    say(i18n.t('spaceAssistant.slow'));
  }, SLOW_AFTER_MS);
  const clear = () => {
    clearTimeout(slow);
    useImportPlaceholderStore.getState().remove(cardId);
  };

  const body: SpaceDispatchBody = {
    requestId,
    canvasId,
    turn: send.turn,
    placement,
    sourceNodeIds: send.sourceNodeIds,
    agentBinding: send.agentBinding,
  };
  try {
    // As an ordinary turn does: what the message is about, drawn strokes
    // included, is read from storage by the Server, so it must be saved first.
    await saveSpaceForSubmission(canvasId);
    await submitSpaceDispatch(body);
  } catch (error) {
    clear();
    toast(
      i18n.t('spaceAssistant.failed', {
        message: error instanceof Error ? error.message : String(error),
      }),
      { tone: 'danger' },
    );
    return false;
  }
  void follow(
    requestId,
    canvasId,
    send.agentBinding,
    (text) => {
      // Once the card says it is slow, only a different reason replaces that.
      if (!slowShown || text !== i18n.t('spaceAssistant.arranging')) say(text);
    },
    clear,
  );
  return true;
}

/** Follow the dispatch and show its progress, then hand over to the node. */
async function follow(
  requestId: string,
  canvasId: string,
  binding: AgentBinding,
  say: (status: string) => void,
  clear: () => void,
): Promise<void> {
  let last: SpaceDispatchView | undefined;
  let queued = false;
  let swapping = false;
  for (let attempt = 0; attempt <= WATCH_RETRIES; attempt++) {
    try {
      await watchSpaceDispatch(requestId, canvasId, (view) => {
        last = view;
        if (
          view.outcome?.kind === 'new_worker' &&
          view.phase !== 'done' &&
          !swapping
        ) {
          // The node is made before the worker's turn starts: swap the card in the step it arrives.
          swapping = true;
          void waitForNode(canvasId, view.outcome.nodeId).then(clear);
        }
        if (view.phase === 'waiting' && !queued) {
          // Nothing more will appear here: the message waits for the worker's current step.
          queued = true;
          clear();
          toast(i18n.t('spaceAssistant.queued'), { tone: 'info' });
        }
        say(phaseText(view.phase) ?? i18n.t('spaceAssistant.arranging'));
      });
      if (last && (last.phase === 'done' || last.phase === 'failed')) break;
    } catch {
      // The stream dropped; the dispatch itself carries on, so look again.
    }
    await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
  }
  if (last?.phase === 'done' && last.outcome) {
    if (last.outcome.kind === 'new_worker')
      await waitForNode(canvasId, last.outcome.nodeId);
    clear();
    if (last.outcome.unconfirmed) {
      toast(
        i18n.t('spaceAssistant.maybeNotDelivered', {
          title: last.outcome.title,
        }),
        { tone: 'warning' },
      );
    } else if (last.degraded === 'worker_unavailable') {
      toast(i18n.t('spaceAssistant.workerUnavailable'), { tone: 'info' });
    } else if (last.degraded === 'worker_busy') {
      toast(i18n.t('spaceAssistant.workerBusy'), { tone: 'info' });
    } else if (last.degraded) {
      toast(
        i18n.t('spaceAssistant.degraded', {
          agent: binding.kind === 'external' ? binding.alias : 'Built-In Pi',
        }),
        { tone: 'info' },
      );
    } else if (last.outcome.kind === 'to_worker') {
      toast(i18n.t('spaceAssistant.handedTo', { title: last.outcome.title }), {
        tone: 'info',
      });
    }
    return;
  }
  clear();
  if (last?.phase === 'failed')
    toast(
      i18n.t('spaceAssistant.failed', { message: last.error ?? 'unknown' }),
      { tone: 'danger' },
    );
}
