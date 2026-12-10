// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { create } from 'zustand';

import useCanvasStore from './canvasStore';
import { usePanelStore } from './panelStore';
import { getSpaceSnapshot, useSpaceDocumentStore } from './spaceDocumentStore';
import { useWorkspaceStore } from './workspaceStore';

import type { PreviewTarget } from './previewWorkspace/model';
import type { RecentCanvasConversationResponse } from '@huabu/shared';

export type CommentDestination = NonNullable<
  RecentCanvasConversationResponse['conversation']
> & {
  canvasId?: string;
};
type StagedDestination =
  | { kind: 'agent'; destination: CommentDestination }
  | { kind: 'temporary'; threadId: string };

function emptyMemory() {
  return {
    scope: {},
    lastComment: null as StagedDestination | null,
    lastPreview: null as CommentDestination | null,
    previewSequence: 0,
    previewOrder: new Map<string, number>(),
  };
}

/** Visit-local user intent, separate from persisted layout and server activity. */
export const useCommentDestinationMemory = create(emptyMemory);

export function commentDestinationKey(destination: CommentDestination) {
  return destination.canvasId
    ? `${destination.canvasId}\0${destination.nodeId}\0${destination.threadId}`
    : `${destination.nodeId}\0${destination.threadId}`;
}

export function isCommentScopeCurrent(canvasId: string, scope: object) {
  const canvas = useCanvasStore.getState();
  const pooledDoc = canvasId
    ? useSpaceDocumentStore.getState().documents[canvasId]
    : undefined;
  const spaceReady = canvasId
    ? (canvas.canvasId === canvasId && !canvas.isLoading) ||
      Boolean(pooledDoc && !pooledDoc.isLoading && !pooledDoc.notFound)
    : usePanelStore.getState().isStudio;
  return (
    scope === useCommentDestinationMemory.getState().scope &&
    spaceReady &&
    !useWorkspaceStore.getState().isSyncing
  );
}

export function rememberCommentDestination(
  canvasId: string,
  scope: object,
  destination: CommentDestination | null,
  threadId: string,
) {
  if (!isCommentScopeCurrent(canvasId, scope)) return;
  const normalizedDestination =
    destination && destination.canvasId === canvasId
      ? { nodeId: destination.nodeId, threadId: destination.threadId }
      : destination;
  useCommentDestinationMemory.setState({
    lastComment: normalizedDestination
      ? { kind: 'agent', destination: normalizedDestination }
      : { kind: 'temporary', threadId },
  });
}

/** Call only at user navigation/interaction boundaries, never on tab restore. */
export function rememberPreviewedAgent(target: PreviewTarget) {
  if (
    useWorkspaceStore.getState().isSyncing ||
    !target.canvasId ||
    (target.kind !== 'node' && target.kind !== 'conversation')
  )
    return;
  const canvas = useCanvasStore.getState();
  const pooledDoc = useSpaceDocumentStore.getState().documents[target.canvasId];
  const nodes =
    target.canvasId === canvas.canvasId
      ? canvas.isLoading
        ? []
        : canvas.nodes
      : pooledDoc && !pooledDoc.isLoading && !pooledDoc.notFound
        ? getSpaceSnapshot(target.canvasId).nodes
        : [];
  const node = nodes.find((item) => item.id === target.nodeId);
  if (
    node?.type !== 'question' ||
    typeof node.data.threadId !== 'string' ||
    !node.data.threadId ||
    (target.kind === 'conversation' && target.threadId !== node.data.threadId)
  )
    return;
  const destination: CommentDestination =
    target.canvasId === canvas.canvasId
      ? { nodeId: node.id, threadId: node.data.threadId }
      : {
          canvasId: target.canvasId,
          nodeId: node.id,
          threadId: node.data.threadId,
        };
  useCommentDestinationMemory.setState((memory) => {
    if (
      (memory.lastPreview?.canvasId ?? canvas.canvasId) === target.canvasId &&
      memory.lastPreview?.nodeId === destination.nodeId &&
      memory.lastPreview.threadId === destination.threadId
    )
      return memory;
    const sequence = memory.previewSequence + 1;
    return {
      lastPreview: destination,
      previewSequence: sequence,
      previewOrder: new Map(memory.previewOrder).set(
        commentDestinationKey(destination),
        sequence,
      ),
    };
  });
}

if (typeof useCanvasStore.subscribe === 'function') {
  useCanvasStore.subscribe((next, previous) => {
    if (
      next.canvasId !== previous.canvasId ||
      (next.isLoading && !previous.isLoading)
    )
      useCommentDestinationMemory.setState(emptyMemory(), true);
  });
}

if (typeof useWorkspaceStore.subscribe === 'function') {
  useWorkspaceStore.subscribe((next, previous) => {
    if (
      next.workspaceId !== previous.workspaceId ||
      next.workspacePath !== previous.workspacePath
    )
      useCommentDestinationMemory.setState(emptyMemory(), true);
  });
}
