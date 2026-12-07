// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import i18next from 'i18next';

import { resolveSpacePreviewTitle } from '@/components/Nodes/spacePreview/spaceShortcutActions';
import useCanvasStore from '@/store/canvasStore';
import {
  selectThreadPendingAttachments,
  useChatStore,
} from '@/store/chatStore';
import { useWorkspaceStore } from '@/store/workspaceStore';

export const HUABU_CHAT_NODES_MIME = 'application/x-huabu-chat-nodes';

export interface ChatNodesDragPayload {
  canvasId: string;
  nodeIds: string[];
}

export function writeChatNodesDragData(
  dataTransfer: DataTransfer | null | undefined,
  payload: ChatNodesDragPayload,
): void {
  if (!dataTransfer || payload.nodeIds.length === 0) return;
  dataTransfer.setData(HUABU_CHAT_NODES_MIME, JSON.stringify(payload));
  dataTransfer.effectAllowed = 'copyMove';
}

export function hasChatNodesDragData(
  dataTransfer: DataTransfer | null | undefined,
): boolean {
  if (!dataTransfer) return false;
  return Array.from(dataTransfer.types ?? []).includes(HUABU_CHAT_NODES_MIME);
}

export function readChatNodesDragData(
  dataTransfer: DataTransfer | null | undefined,
): ChatNodesDragPayload | null {
  if (!dataTransfer) return null;
  const raw = dataTransfer.getData(HUABU_CHAT_NODES_MIME);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      typeof (parsed as { canvasId?: unknown }).canvasId !== 'string' ||
      !Array.isArray((parsed as { nodeIds?: unknown }).nodeIds)
    ) {
      return null;
    }
    const canvasId = (parsed as { canvasId: string }).canvasId;
    const nodeIds = (parsed as { nodeIds: unknown[] }).nodeIds.filter(
      (id): id is string => typeof id === 'string' && id.length > 0,
    );
    return canvasId && nodeIds.length > 0 ? { canvasId, nodeIds } : null;
  } catch {
    return null;
  }
}

export interface AttachNodesToChatParams {
  threadId: string;
  canvasId: string;
  nodeIds: readonly string[];
  anchorNodeId?: string;
  onCommit?: () => void;
}

/**
 * Attach one or more live Space nodes as explicit pending composer sources on
 * `threadId`, matching `@mention` and adjacent-preview `+` attachment chips.
 */
export function attachNodesToChatThread({
  threadId,
  canvasId,
  nodeIds,
  anchorNodeId,
  onCommit,
}: AttachNodesToChatParams): number {
  const canvas = useCanvasStore.getState();
  if (!threadId || !canvasId || canvas.canvasId !== canvasId) return 0;

  const nodeById = new Map(canvas.nodes.map((node) => [node.id, node]));
  const spaceTitles = useWorkspaceStore.getState().spaceTitles;
  const chat = useChatStore.getState();
  const existingNodeIds = new Set(
    selectThreadPendingAttachments(chat, threadId)
      .filter((att) => !att.content && !att.url && Boolean(att.originNodeId))
      .map((att) => att.originNodeId as string),
  );

  let attachedCount = 0;
  for (const nodeId of nodeIds) {
    if (!nodeId || nodeId === anchorNodeId || existingNodeIds.has(nodeId)) {
      continue;
    }
    const node = nodeById.get(nodeId);
    if (!node) continue;
    const label =
      node.type === 'spacePreview'
        ? resolveSpacePreviewTitle(
            node,
            spaceTitles,
            i18next.t('spacePreview.untitledSpace', 'Untitled Space'),
          )
        : (typeof node.data.label === 'string' && node.data.label.trim()) ||
          i18next.t('node.untitled', 'Untitled');

    chat.addPendingAttachment(threadId, {
      type: 'text',
      source: 'selection',
      originNodeId: node.id,
      label,
    });
    existingNodeIds.add(node.id);
    attachedCount += 1;
  }

  if (attachedCount > 0) {
    onCommit?.();
  }
  return attachedCount;
}

const POINTER_HOVER_ATTR = 'data-chat-pointer-drop-over';

let hoveredDropSurface: HTMLElement | null = null;

export function clearPointerChatDropHover(): void {
  if (hoveredDropSurface) {
    hoveredDropSurface.removeAttribute(POINTER_HOVER_ATTR);
    hoveredDropSurface = null;
  }
}

export interface ChatPointerDropTarget {
  surface: HTMLElement;
  threadId: string;
  canvasId: string;
  anchorNodeId?: string;
}

export function findChatDropTargetAtPoint(
  clientX: number,
  clientY: number,
  sourceCanvasId: string,
): ChatPointerDropTarget | null {
  if (
    typeof document === 'undefined' ||
    typeof document.elementFromPoint !== 'function' ||
    !Number.isFinite(clientX) ||
    !Number.isFinite(clientY)
  ) {
    return null;
  }
  const hit = document.elementFromPoint(clientX, clientY);
  const surface = hit?.closest<HTMLElement>(
    '[data-chat-input-surface][data-chat-drop-thread-id]',
  );
  if (!surface) return null;
  const threadId = surface.getAttribute('data-chat-drop-thread-id') ?? '';
  const canvasId = surface.getAttribute('data-chat-drop-canvas-id') ?? '';
  if (!threadId || !canvasId || canvasId !== sourceCanvasId) return null;
  const anchorNodeId =
    surface.getAttribute('data-chat-drop-anchor-node-id') || undefined;
  return { surface, threadId, canvasId, anchorNodeId };
}

export function extractDndPointerCoordinates(event: {
  activatorEvent: Event;
  delta: { x: number; y: number };
}): { clientX: number; clientY: number } | null {
  const { activatorEvent, delta } = event;
  if ('clientX' in activatorEvent && 'clientY' in activatorEvent) {
    const startX = (activatorEvent as MouseEvent).clientX;
    const startY = (activatorEvent as MouseEvent).clientY;
    if (Number.isFinite(startX) && Number.isFinite(startY)) {
      return { clientX: startX + delta.x, clientY: startY + delta.y };
    }
  }
  if ('touches' in activatorEvent) {
    const touch =
      (activatorEvent as TouchEvent).touches[0] ??
      (activatorEvent as TouchEvent).changedTouches[0];
    if (touch) {
      return {
        clientX: touch.clientX + delta.x,
        clientY: touch.clientY + delta.y,
      };
    }
  }
  return null;
}

export function updatePointerChatDropHover(
  coords: { clientX: number; clientY: number } | null,
  sourceCanvasId: string,
): boolean {
  const target = coords
    ? findChatDropTargetAtPoint(coords.clientX, coords.clientY, sourceCanvasId)
    : null;
  if (hoveredDropSurface && hoveredDropSurface !== target?.surface) {
    hoveredDropSurface.removeAttribute(POINTER_HOVER_ATTR);
  }
  hoveredDropSurface = target?.surface ?? null;
  if (hoveredDropSurface) {
    hoveredDropSurface.setAttribute(POINTER_HOVER_ATTR, 'true');
    return true;
  }
  return false;
}

export function dropNodesOnChatAtPoint(
  coords: { clientX: number; clientY: number } | null,
  sourceCanvasId: string,
  nodeIds: readonly string[],
): boolean {
  clearPointerChatDropHover();
  if (!coords || nodeIds.length === 0) return false;
  const target = findChatDropTargetAtPoint(
    coords.clientX,
    coords.clientY,
    sourceCanvasId,
  );
  if (!target) return false;
  attachNodesToChatThread({
    threadId: target.threadId,
    canvasId: target.canvasId,
    nodeIds,
    anchorNodeId: target.anchorNodeId,
  });
  const textarea = target.surface.querySelector<HTMLTextAreaElement>(
    'textarea:not(:disabled)',
  );
  textarea?.focus();
  return true;
}
