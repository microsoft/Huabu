// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  createId,
  SPACE_DISPATCH_MAX_SOURCE_NODES,
  type SpaceDispatchView,
} from '@huabu/shared';
import {
  getAbsolutePosition,
  getNodeDefaultSize,
} from '@huabu/shared/canvas-engine';

import {
  getSpaceDispatch,
  submitSpaceDispatch,
  watchSpaceDispatch,
} from '@/api/spaceAssistant';
import { toast } from '@/components/Common/Toast';
import { computeAdjacentNodePlacement } from '@/components/Nodes/nodePlacement';
import { i18n } from '@/i18n';
import useCanvasStore from '@/store/canvasStore';
import {
  IMPORT_PLACEHOLDER_ID_PREFIX,
  useImportPlaceholderStore,
} from '@/store/importPlaceholderStore';
import { saveSpaceForSubmission } from '@/store/spaceDocumentStore';
import { useWorkspaceStore } from '@/store/workspaceStore';
import { getMountedCanvasViewportCenter } from '@/utils/canvasViewport';

import type {
  AgentBinding,
  SpaceAssistantTurn,
  SpaceDispatchBody,
  SpaceDispatchQuery,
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

/** Cap on the words of the selected Notes handed to the router. */
const SELECTION_TEXT_LIMIT = 1_500;

/**
 * The turn with the words of its selected Notes added for the router: the
 * selection context names a Note but does not carry its text, and a message
 * that is only a selection would otherwise reach the router as "not text".
 */
function withSelectionText(
  canvasId: string,
  turn: SpaceAssistantTurn,
): SpaceAssistantTurn {
  const canvas = useCanvasStore.getState();
  if (turn.selectionText || canvas.canvasId !== canvasId) return turn;
  const ids = new Set(
    (turn.canvasContext?.selectedNodes ?? [])
      .filter((node) => node.type === 'note')
      .map((node) => node.id),
  );
  if (!ids.size) return turn;
  const text = canvas.nodes
    .filter((node) => ids.has(node.id))
    .flatMap((node) => {
      const data = node.data as
        | { content?: unknown; contentMissing?: unknown }
        | undefined;
      return typeof data?.content === 'string' && !data.contentMissing
        ? [data.content.trim()]
        : [];
    })
    .filter(Boolean)
    .join(' / ')
    .slice(0, SELECTION_TEXT_LIMIT);
  return text ? { ...turn, selectionText: text } : turn;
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
  const { workspaceId, isSyncing } = useWorkspaceStore.getState();
  if (!workspaceId || isSyncing) {
    toast(i18n.t('spaceHierarchy.workspaceChanged'), { tone: 'danger' });
    return false;
  }
  const requestId = send.requestId ?? createId('request');
  const cardId = `${IMPORT_PLACEHOLDER_ID_PREFIX}space-${requestId}`;
  const size = getNodeDefaultSize('question');
  // The cards of messages still on their way take room too: two sent in a row
  // about the same node would otherwise be given the same place.
  const pendingCards = useImportPlaceholderStore
    .getState()
    .placeholders.filter(
      (card) => card.canvasId === canvasId && card.id !== cardId,
    )
    .map((card) => ({
      id: card.id,
      type: card.nodeType,
      position: { x: card.x, y: card.y },
      width: card.width,
      height: card.height,
    }));
  const placement = computeAdjacentNodePlacement({
    nodes: [
      ...useCanvasStore.getState().nodes,
      ...pendingCards,
    ] as unknown as NestableNode[],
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
    workspaceId,
    requestId,
    canvasId,
    turn: withSelectionText(canvasId, send.turn),
    placement,
    // A larger selection is still sent; the new node is connected to the first ones.
    sourceNodeIds: send.sourceNodeIds.slice(0, SPACE_DISPATCH_MAX_SOURCE_NODES),
    agentBinding: send.agentBinding,
  };
  try {
    // As an ordinary turn does: what the message is about, drawn strokes
    // included, is read from storage by the Server, so it must be saved first.
    await saveSpaceForSubmission(canvasId);
    const current = useWorkspaceStore.getState();
    if (current.workspaceId !== workspaceId || current.isSyncing)
      throw new Error(i18n.t('spaceHierarchy.workspaceChanged'));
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
    { canvasId, workspaceId },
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
  query: SpaceDispatchQuery,
  binding: AgentBinding,
  say: (status: string) => void,
  clear: () => void,
): Promise<void> {
  const { canvasId, workspaceId } = query;
  const stillHere = () => {
    const current = useWorkspaceStore.getState();
    return current.workspaceId === workspaceId && !current.isSyncing;
  };
  let last: SpaceDispatchView | undefined;
  let swapping = false;
  const show = (view: SpaceDispatchView) => {
    if (!stillHere()) return;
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
    say(phaseText(view.phase) ?? i18n.t('spaceAssistant.arranging'));
  };
  let failures = 0;
  let delay = 1000;
  while (stillHere()) {
    try {
      if (last?.admitted) {
        await new Promise((resolve) => setTimeout(resolve, delay));
        if (!stillHere()) return clear();
        show(await getSpaceDispatch(requestId, query));
        delay = Math.min(delay * 2, 5000);
      } else {
        await watchSpaceDispatch(requestId, query, show);
      }
      if (last?.phase === 'done' || last?.phase === 'failed') break;
      if (last?.admitted) {
        failures = 0;
        continue;
      }
    } catch {
      // The dispatch itself carries on. Retry only the observation.
    }
    if (++failures > WATCH_RETRIES) break;
    await new Promise((resolve) => setTimeout(resolve, 1000 * failures));
  }
  if (!stillHere()) return clear();
  if (last?.phase === 'done' && last.outcome) {
    if (last.outcome.kind === 'new_worker')
      await waitForNode(canvasId, last.outcome.nodeId);
    clear();
    if (!stillHere()) return;
    if (last.outcome.unconfirmed) {
      toast(
        i18n.t('spaceAssistant.maybeNotDelivered', {
          title: last.outcome.title,
        }),
        { tone: 'warning' },
      );
    } else if (last.degraded === 'worker_unavailable') {
      toast(i18n.t('spaceAssistant.workerUnavailable'), { tone: 'info' });
    } else if (last.degraded) {
      toast(
        i18n.t('spaceAssistant.degraded', {
          agent: binding.kind === 'external' ? binding.alias : 'Built-In Pi',
        }),
        { tone: 'info' },
      );
    } else if (last.outcome.kind === 'to_worker') {
      // `next_turn`: the message is in the worker's Inbox behind its running step.
      toast(
        last.outcome.delivery === 'next_turn'
          ? i18n.t('spaceAssistant.queued')
          : i18n.t('spaceAssistant.handedTo', { title: last.outcome.title }),
        { tone: 'info' },
      );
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
