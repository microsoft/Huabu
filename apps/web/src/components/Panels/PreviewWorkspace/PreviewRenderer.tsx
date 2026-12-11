// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Resolves a preview target to a rendered surface.
 *
 * The target is resolved here, at render time, rather than copying mutable
 * node data onto the tab — so an edit or a type change is reflected without
 * the workspace holding a stale copy (§7 of the proposal).
 *
 * Every Chat this renders is handed its own session, which is what lets two
 * of them be mounted at once: nothing here asks the store which thread is
 * current.
 */

import { useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { Spinner } from '@/components/Common/Spinner';
import { FileReferencePreview } from '@/components/Nodes/fileReference/FileReferencePreview';
import { PreviewSpaceProvider } from '@/components/Nodes/PreviewSpaceContext';
import useCanvasStore from '@/store/canvasStore';
import { conversationViewForNode } from '@/store/conversationOwner';
import { usePanelStore } from '@/store/panelStore';
import { previewTargetKey } from '@/store/previewWorkspace/scrollMemory';
import {
  deleteSpaceNodes,
  useSpaceCanWrite,
  useSpaceIsLoading,
  useSpaceNode,
} from '@/store/spaceDocumentStore';
import { isPdfDevicePath } from '@/utils/deviceFile';

import { ChatPanel } from '../ChatPanel';
import {
  OwnedConversationPreview,
  SpaceConversationPreview,
} from './SpaceConversationPreview';
import { UrlPreview } from './UrlPreview';
import { ExpandedNodePanel } from '../ExpandedNodePanel/ExpandedNodePanel';
import { PreviewSearchBody } from '../ExpandedNodePanel/PreviewSearchBody';

import type { AcpConnectionInfo } from '../ChatPanel/AcpConnectionBadge';
import type { ChatSession } from '@/hooks/useChatSession';
import type { PreviewTarget } from '@/store/previewWorkspace/model';
import type { Node } from '@xyflow/react';
import type { ReactNode } from 'react';

function PreviewSpaceScope({
  canvasId,
  children,
}: {
  canvasId: string | null;
  children: ReactNode;
}) {
  const canWrite = useSpaceCanWrite(canvasId);
  const deleteNodes = useCallback(
    (nodeIds: string[]) => {
      if (canvasId) {
        deleteSpaceNodes(canvasId, nodeIds);
      }
    },
    [canvasId],
  );
  return (
    <PreviewSpaceProvider
      canvasId={canvasId}
      canWrite={canWrite}
      deleteNodes={deleteNodes}
    >
      {children}
    </PreviewSpaceProvider>
  );
}

export type ChatConnectionChangeHandler = (
  tabId: string,
  targetKey: string,
  connection: AcpConnectionInfo | null,
) => void;

/**
 * The conversation a Question node owns, or `null` when it has no thread
 * yet — a node mints its thread on first open, so there is nothing to show
 * before that.
 */
function questionSession(
  node: Node,
  targetCanvasId: string,
  activeCanvasId: string,
  isStudio: boolean,
): ChatSession | null {
  const conversationView = conversationViewForNode(node, targetCanvasId);
  if (!conversationView) return null;

  return {
    threadId: conversationView.conversationOwner.threadId,
    canvasId: isStudio
      ? conversationView.conversationOwner.canvasId
      : activeCanvasId,
    ownerCanvasId: conversationView.conversationOwner.canvasId,
    conversationView,
  };
}

export function PreviewRenderer({
  tabId,
  isActive = true,
  activationId,
  target,
  adjacentNodeTarget,
  onClose,
  onCommit,
  renameRequestNonce,
  onRenameRequestHandled,
  titleEditorHost,
  onChatConnectionChange,
  onRenameKeyboardEnd,
  nodeFocusRequestNonce,
  onNodeFocusRequestHandled,
  chatOpenRequest,
  onChatOpenRequestHandled,
  hasFocusPriority,
}: {
  tabId: string;
  isActive?: boolean;
  activationId?: number;
  target: PreviewTarget;
  /** Active node shown in the other split group, offered as a source. */
  adjacentNodeTarget?: Extract<PreviewTarget, { kind: 'node' }>;
  /** Closes the tab rendering this target. */
  onClose: () => void;
  /** Promotes this tab after its target receives a persistent mutation. */
  onCommit: () => void;
  renameRequestNonce?: number;
  onRenameRequestHandled?: (nonce: number) => void;
  titleEditorHost?: HTMLElement | null;
  onChatConnectionChange?: ChatConnectionChangeHandler;
  onRenameKeyboardEnd?: () => void;
  /** One-shot request for this tab's editable node surface. */
  nodeFocusRequestNonce?: number;
  onNodeFocusRequestHandled: (nonce: number) => void;
  chatOpenRequest?: {
    position: 'last-user' | 'bottom';
    turn?: string;
    nonce: number;
  };
  onChatOpenRequestHandled: (nonce: number) => void;
  /** Whether this tab's group is the focused one (§14). */
  hasFocusPriority: boolean;
}) {
  const { t } = useTranslation();
  const targetKey = previewTargetKey(target);
  const handleConnectionChange = useCallback(
    (connection: AcpConnectionInfo | null) =>
      onChatConnectionChange?.(tabId, targetKey, connection),
    [onChatConnectionChange, tabId, targetKey],
  );
  const activeCanvasId = useCanvasStore((s) => s.canvasId);
  const isStudio = usePanelStore((s) => s.isStudio);
  const node = useSpaceNode(
    target.kind === 'node' ? target.canvasId : null,
    target.kind === 'node' ? target.nodeId : undefined,
  );
  const isSpaceLoading = useSpaceIsLoading(
    target.kind === 'node' ? target.canvasId : null,
  );
  const adjacentNode = useSpaceNode(
    adjacentNodeTarget?.canvasId,
    adjacentNodeTarget?.nodeId,
  );
  const adjacentNodeSourceId =
    adjacentNode &&
    !conversationViewForNode(adjacentNode, adjacentNodeTarget?.canvasId ?? '')
      ? adjacentNode.id
      : undefined;
  const adjacentNodeSourceCanvasId = adjacentNodeSourceId
    ? adjacentNodeTarget?.canvasId
    : undefined;

  const session = useMemo<ChatSession | null>(() => {
    if (target.kind === 'chat') {
      return {
        threadId: target.threadId,
        canvasId: target.canvasId,
        ownerCanvasId: target.canvasId,
        conversationView: null,
      };
    }
    if (target.kind !== 'node') return null;
    return node
      ? questionSession(node, target.canvasId, activeCanvasId, isStudio)
      : null;
  }, [activeCanvasId, isStudio, target, node]);

  if (target.kind === 'url') {
    return (
      <PreviewSpaceScope canvasId={target.canvasId}>
        <UrlPreview url={target.url} />
      </PreviewSpaceScope>
    );
  }

  if (target.kind === 'file')
    return (
      <PreviewSpaceScope canvasId={target.canvasId ?? null}>
        <div
          tabIndex={-1}
          data-search-scope="node"
          data-search-node-id={targetKey}
          className="bg-surface flex h-full w-full flex-col overflow-hidden"
        >
          <PreviewSearchBody
            searchId={targetKey}
            hasFocusPriority={hasFocusPriority}
            requiresAdapter={isPdfDevicePath(target.path)}
          >
            <FileReferencePreview
              searchNodeId={targetKey}
              scrollViewKey={targetKey}
              data={{
                fileReference: {
                  agentletId: target.agentletId,
                  path: target.path,
                  ...(target.deviceName
                    ? { deviceName: target.deviceName }
                    : {}),
                },
              }}
            />
          </PreviewSearchBody>
        </div>
      </PreviewSpaceScope>
    );

  if (target.kind === 'conversation') {
    return (
      <PreviewSpaceScope canvasId={target.canvasId}>
        <SpaceConversationPreview
          target={target}
          previewTabId={tabId}
          isActive={isActive}
          activationId={activationId}
          adjacentNodeSourceId={adjacentNodeSourceId}
          adjacentNodeSourceCanvasId={adjacentNodeSourceCanvasId}
          onCommit={onCommit}
          hideDuplicateTitle
          titleEditorHost={titleEditorHost}
          onConnectionChange={
            onChatConnectionChange ? handleConnectionChange : undefined
          }
          renameRequestNonce={renameRequestNonce}
          onRenameRequestHandled={onRenameRequestHandled}
          onRenameKeyboardEnd={onRenameKeyboardEnd}
          openPositionRequest={chatOpenRequest}
          onOpenPositionHandled={onChatOpenRequestHandled}
        />
      </PreviewSpaceScope>
    );
  }

  if (session) {
    const Conversation = session.conversationView
      ? OwnedConversationPreview
      : ChatPanel;
    return (
      <PreviewSpaceScope canvasId={target.canvasId}>
        <Conversation
          session={session}
          previewTabId={tabId}
          isActive={isActive}
          activationId={activationId}
          adjacentNodeSourceId={adjacentNodeSourceId}
          adjacentNodeSourceCanvasId={adjacentNodeSourceCanvasId}
          onCommit={onCommit}
          hideDuplicateTitle
          titleEditorHost={titleEditorHost}
          onConnectionChange={
            onChatConnectionChange ? handleConnectionChange : undefined
          }
          renameRequestNonce={renameRequestNonce}
          onRenameRequestHandled={onRenameRequestHandled}
          onRenameKeyboardEnd={onRenameKeyboardEnd}
          openPositionRequest={chatOpenRequest}
          onOpenPositionHandled={onChatOpenRequestHandled}
        />
      </PreviewSpaceScope>
    );
  }

  // An unbound Chat target always resolves; only a Question node can be
  // waiting for its thread.
  if (target.kind === 'chat') return null;

  if (!node) {
    if (isSpaceLoading) {
      return (
        <div className="text-fg-muted flex h-full items-center justify-center gap-2 p-6 text-sm">
          <Spinner size="sm" />
          <span>{t('status.loadingProgress')}</span>
        </div>
      );
    }
    // A tab can outlive its node when deletion arrives from elsewhere;
    // validation removes it, and this covers the frame in between.
    return (
      <div className="text-fg-subtle flex h-full items-center justify-center text-sm">
        {t('preview.nodeUnavailable')}
      </div>
    );
  }

  return (
    <PreviewSpaceScope canvasId={target.canvasId}>
      <ExpandedNodePanel
        canvasId={target.canvasId}
        nodeId={node.id}
        onClose={onClose}
        onCommit={onCommit}
        embedded
        hideDuplicateTitle
        titleEditorHost={titleEditorHost}
        renameRequestNonce={renameRequestNonce}
        onRenameRequestHandled={onRenameRequestHandled}
        onRenameKeyboardEnd={onRenameKeyboardEnd}
        hasFocusPriority={hasFocusPriority}
        nodeFocusRequestNonce={nodeFocusRequestNonce}
        onNodeFocusRequestHandled={onNodeFocusRequestHandled}
      />
    </PreviewSpaceScope>
  );
}
