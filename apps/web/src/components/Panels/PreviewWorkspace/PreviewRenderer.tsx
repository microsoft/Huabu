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

import { FileReferencePreview } from '@/components/Nodes/fileReference/FileReferencePreview';
import useCanvasStore from '@/store/canvasStore';
import { conversationViewForNode } from '@/store/conversationOwner';
import { previewTargetKey } from '@/store/previewWorkspace/scrollMemory';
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
function questionSession(node: Node, canvasId: string): ChatSession | null {
  const conversationView = conversationViewForNode(node, canvasId);
  if (!conversationView) return null;

  return {
    threadId: conversationView.conversationOwner.threadId,
    canvasId,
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
  const node = useCanvasStore((s) =>
    target.kind === 'node'
      ? s.nodes.find((n) => n.id === target.nodeId)
      : undefined,
  );
  const adjacentNode = useCanvasStore((s) =>
    adjacentNodeTarget
      ? s.nodes.find((candidate) => candidate.id === adjacentNodeTarget.nodeId)
      : undefined,
  );
  const adjacentNodeSourceId =
    adjacentNode &&
    !conversationViewForNode(adjacentNode, adjacentNodeTarget?.canvasId ?? '')
      ? adjacentNode.id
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
    return node ? questionSession(node, target.canvasId) : null;
  }, [target, node]);

  if (target.kind === 'url') return <UrlPreview url={target.url} />;

  if (target.kind === 'file')
    return (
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
                ...(target.deviceName ? { deviceName: target.deviceName } : {}),
              },
            }}
          />
        </PreviewSearchBody>
      </div>
    );

  if (target.kind === 'conversation') {
    return (
      <SpaceConversationPreview
        target={target}
        previewTabId={tabId}
        isActive={isActive}
        activationId={activationId}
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
    );
  }

  if (session) {
    const Conversation = session.conversationView
      ? OwnedConversationPreview
      : ChatPanel;
    return (
      <Conversation
        session={session}
        previewTabId={tabId}
        isActive={isActive}
        activationId={activationId}
        adjacentNodeSourceId={adjacentNodeSourceId}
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
    );
  }

  // An unbound Chat target always resolves; only a Question node can be
  // waiting for its thread.
  if (target.kind === 'chat') return null;

  if (!node) {
    // A tab can outlive its node when deletion arrives from elsewhere;
    // validation removes it, and this covers the frame in between.
    return (
      <div className="text-fg-subtle flex h-full items-center justify-center text-sm">
        {t('preview.nodeUnavailable')}
      </div>
    );
  }

  return (
    <ExpandedNodePanel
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
  );
}
