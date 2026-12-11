// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { toast } from '@/components/Common/Toast';
import { hasNodePreview } from '@/components/Nodes/previewableNodeTypes';
import {
  getSpacePreviewTargetId,
  openSpaceShortcutTarget,
  resolveSpaceShortcutTargetStatus,
} from '@/components/Nodes/spacePreview/spaceShortcutActions';
import { i18n } from '@/i18n';
import useCanvasStore from '@/store/canvasStore';
import { usePanelStore } from '@/store/panelStore';
import { openPreviewNode } from '@/store/previewWorkspace/actions';
import { usePreviewWorkspaceStore } from '@/store/previewWorkspace/store';
import {
  ensureSpaceLoaded,
  getSpaceSnapshot,
} from '@/store/spaceDocumentStore';
import { useWorkspaceStore } from '@/store/workspaceStore';
import { appNavigate } from '@/utils/appNavigation';
import { revealNodesOnCanvas } from '@/utils/canvasViewport';
import { buildNodeDeepLink } from '@/utils/nodeDeepLink';

import type { NodeReference } from '@/utils/nodeDeepLink';

const DOUBLED_PREFIX = 'node-node-';
const LOCATE_ONLY_STATE_KEY = 'locateNodeOnly';

/** Whether a navigation came from a document link, which must not open a preview. */
export function isLocateOnlyNavigation(state: unknown): boolean {
  return (
    typeof state === 'object' &&
    state !== null &&
    (state as Record<string, unknown>)[LOCATE_ONLY_STATE_KEY] === true
  );
}

export function shouldDeferNodeDeepLinkActivation(
  nodeId: string,
  { openPreview }: { openPreview: boolean },
): boolean {
  if (!openPreview) return false;
  const canvas = useCanvasStore.getState();
  const node =
    canvas.nodes.find((candidate) => candidate.id === nodeId) ??
    (nodeId.startsWith(DOUBLED_PREFIX)
      ? canvas.nodes.find(
          (candidate) => candidate.id === nodeId.slice('node-'.length),
        )
      : undefined);
  if (!node || node.type !== 'spacePreview') return false;
  const targetId = getSpacePreviewTargetId(node);
  if (!targetId) return false;
  const workspace = useWorkspaceStore.getState();
  if (resolveSpaceShortcutTargetStatus(targetId, workspace) !== 'loading') {
    return false;
  }
  if (
    workspace.isReady &&
    !workspace.isSyncing &&
    workspace.spaceTitlesStatus === 'idle'
  ) {
    void workspace.refreshSpaceTitles();
  }
  return true;
}

/**
 * Select a node of the loaded Space, reveal it on the canvas and, when Layers
 * is showing (or the Canvas is not), bring its Layers row into view. With
 * `openPreview` (URL deep links) it also opens the node's permanent preview —
 * a Question opens its conversation at the latest message. In-document node
 * links only locate, so following one never replaces what the user is reading.
 * Returns false, after telling the user, when the node is not in the loaded
 * Space.
 */
export function activateNodeTarget(
  nodeId: string,
  { openPreview }: { openPreview: boolean },
): boolean {
  const canvas = useCanvasStore.getState();
  // The `#node-<id>` notation invites doubling the prefix every node ID
  // already carries; accept that slip instead of reporting a live node missing.
  const node =
    canvas.nodes.find((candidate) => candidate.id === nodeId) ??
    (nodeId.startsWith(DOUBLED_PREFIX)
      ? canvas.nodes.find(
          (candidate) => candidate.id === nodeId.slice('node-'.length),
        )
      : undefined);
  if (!node) {
    toast(i18n.t('canvasPage.nodeTargetUnavailable'), { tone: 'warning' });
    return false;
  }

  if (!usePanelStore.getState().isStudio) {
    canvas.selectNodes([node.id], false);
  }
  const previewOpened =
    openPreview &&
    (node.type === 'spacePreview'
      ? Boolean(
          getSpacePreviewTargetId(node) &&
          openSpaceShortcutTarget({
            targetCanvasId: getSpacePreviewTargetId(node),
            entryNodeId: node.id,
            sourceCanvasId: canvas.canvasId,
          }),
        )
      : openNodePreview(node, { markReadIntent: false }));
  const { rfInstance, canvasWrapper } = canvas;
  const canvasMounted = !!rfInstance && !!canvasWrapper;
  if (canvasMounted) {
    revealNodesOnCanvas(rfInstance, canvasWrapper, [node.id], 400);
  } else {
    // Fullscreen preview unmounts the Canvas. Stay in fullscreen — the user is
    // reading — and queue the reveal for when the Canvas is mounted again.
    useCanvasStore.setState({ pendingRevealNodeIds: [node.id] });
  }
  // Sidebar mirrors the location: it follows when Layers is showing, and opens
  // only when the Canvas cannot show the node AND no preview was just opened.
  usePanelStore
    .getState()
    .requestLayerLocate(node.id, { open: !canvasMounted && !previewOpened });
  return true;
}

export interface OpenNodePreviewOptions {
  canvasId?: string;
  /** Open a reusable inspection tab rather than a permanent one. */
  transient?: boolean;
  markReadIntent?: boolean;
  /** Do not move focus into the Preview (see `openPreviewNode`). */
  preserveFocus?: boolean;
  /** An Agent opened from a list row is the person's choice of Agent. */
  userInitiated?: boolean;
  /** Tell the person when the node has nothing to open. On by default. */
  notify?: boolean;
}

/**
 * Open a node's Preview: permanent unless `transient`. A Question opens its
 * conversation, and only when it has one; any other node opens when its type
 * has a Preview. Returns whether a Preview was opened. This is the one opener
 * for deep links and for Layers and Topics rows.
 */
export function openNodePreview(
  node: { id: string; type?: string; data: Record<string, unknown> },
  options: OpenNodePreviewOptions = {},
): boolean {
  if (node.type === 'spacePreview') {
    const targetCanvasId = getSpacePreviewTargetId(node);
    if (targetCanvasId) {
      return openSpaceShortcutTarget({
        targetCanvasId,
        entryNodeId: node.id,
        ...(options.canvasId ? { sourceCanvasId: options.canvasId } : {}),
      });
    }
  }
  const isQuestion = node.type === 'question';
  const hasThread =
    typeof node.data.threadId === 'string' && node.data.threadId.length > 0;
  if (isQuestion ? hasThread : hasNodePreview(node.type ?? '')) {
    const tabId = openPreviewNode(node.id, {
      ...(options.canvasId ? { canvasId: options.canvasId } : {}),
      transient: options.transient ?? false,
      ...(options.markReadIntent === undefined
        ? {}
        : { markReadIntent: options.markReadIntent }),
      ...(options.preserveFocus ? { preserveFocus: true } : {}),
      ...(isQuestion && options.userInitiated ? { userInitiated: true } : {}),
    });
    if (isQuestion && tabId) {
      usePreviewWorkspaceStore.getState().requestChatOpen(tabId, 'bottom');
    }
    return Boolean(tabId);
  }
  if (options.notify ?? true) {
    toast(i18n.t('canvasPage.nodeFocusedNoPreview'), { tone: 'info' });
  }
  return false;
}

/**
 * Follow an in-document node link. A Space-relative reference belongs to the
 * Space that owns the document (`sourceCanvasId`), which is not the loaded
 * Space when a conversation is presented from another one. A reference to
 * another Space navigates there and lets the deep-link coordinator locate the
 * node, carrying the locate-only intent in router state. Returns false only
 * when that navigation is impossible, so the caller can fall back to ordinary
 * URL handling.
 */
export function openNodeReference(
  reference: NodeReference,
  sourceCanvasId?: string,
): boolean {
  const loadedCanvasId = useCanvasStore.getState().canvasId;
  const targetCanvasId = reference.canvasId ?? sourceCanvasId ?? loadedCanvasId;
  const inStudio = usePanelStore.getState().isStudio;
  if (targetCanvasId && targetCanvasId === loadedCanvasId) {
    // In Studio (Canvas unmounted), open the target in Preview so following an
    // in-document `#node-...` link surfaces the referenced node directly.
    activateNodeTarget(reference.nodeId, { openPreview: inStudio });
    return true;
  }
  if (inStudio && targetCanvasId) {
    const normalizedId = reference.nodeId.startsWith(DOUBLED_PREFIX)
      ? reference.nodeId.slice('node-'.length)
      : reference.nodeId;
    const resolveAndOpen = async () => {
      const snap = getSpaceSnapshot(targetCanvasId);
      const targetNode =
        snap.nodes.find((candidate) => candidate.id === reference.nodeId) ??
        snap.nodes.find((candidate) => candidate.id === normalizedId);
      if (!targetNode) {
        toast(i18n.t('canvasPage.nodeTargetUnavailable'), { tone: 'warning' });
        return;
      }
      if (targetNode.type === 'spacePreview') {
        const shortcutTargetId = getSpacePreviewTargetId(targetNode);
        const workspace = useWorkspaceStore.getState();
        if (
          shortcutTargetId &&
          workspace.isReady &&
          !workspace.isSyncing &&
          resolveSpaceShortcutTargetStatus(shortcutTargetId, workspace) ===
            'loading'
        ) {
          await workspace.refreshSpaceTitles();
        }
      }
      openNodePreview(
        {
          id: targetNode.id,
          type: targetNode.type,
          data: (targetNode.data ?? {}) as Record<string, unknown>,
        },
        { canvasId: targetCanvasId, markReadIntent: false },
      );
    };
    const currentSnap = getSpaceSnapshot(targetCanvasId);
    if (!currentSnap.isLoading && currentSnap.nodes.length > 0) {
      void resolveAndOpen();
    } else {
      void ensureSpaceLoaded(targetCanvasId).then(resolveAndOpen);
    }
    return true;
  }
  if (!targetCanvasId) return false;
  const url = new URL(
    buildNodeDeepLink(window.location.origin, targetCanvasId, reference.nodeId),
  );
  return appNavigate(`${url.pathname}${url.search}`, {
    state: {
      [LOCATE_ONLY_STATE_KEY]: true,
      returnToSpace: loadedCanvasId,
      workspaceId: useWorkspaceStore.getState().workspaceId,
    },
  });
}
