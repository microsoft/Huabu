// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * One preview group: a tab strip over a bounded set of rendered panels.
 *
 * The active tab, recent Chat viewports, one eligible warm tab, and up to
 * `MAX_INACTIVE_BROWSER_PDF_TABS` recent browser-mode PDF tabs retain their
 * component state. Older and resource-heavy tabs are unmounted (§4).
 */

import { FileText, FolderTree, Sparkles } from 'lucide-react';
import { Activity, useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';

import { Button } from '@/components/Common/Button';
import { RetainedPreviewTabScope } from '@/components/Nodes/pdf/browserPdfViewer';
import useCanvasStore from '@/store/canvasStore';
import { rememberPreviewedAgent } from '@/store/commentDestinationMemory';
import { previewTargetKey } from '@/store/previewWorkspace/scrollMemory';
import { usePreviewWorkspaceStore } from '@/store/previewWorkspace/store';
import { useSpaceDocumentStore } from '@/store/spaceDocumentStore';

import { PreviewRenderer } from './PreviewRenderer';
import {
  panelElementId,
  PreviewTabStrip,
  tabElementId,
} from './PreviewTabStrip';
import {
  canRetainPreviewNode,
  selectRetainedPreviewTabs,
} from './retainedPreviewTabs';
import { useRecentChatTabs } from '../ChatPanel/RecentChatHistories';

import type { ChatConnectionChangeHandler } from './PreviewRenderer';
import type { TabDropIndicator } from './tabDnd';
import type { AcpConnectionInfo } from '../ChatPanel/AcpConnectionBadge';
import type {
  CanvasPreviewWorkspace,
  ClosePreviewTabsScope,
  PreviewGroup as PreviewGroupModel,
  PreviewTarget,
} from '@/store/previewWorkspace/model';

type PreviewGroupProps = {
  group: PreviewGroupModel;
  workspace: CanvasPreviewWorkspace;
  adjacentNodeTarget?: Extract<PreviewTarget, { kind: 'node' }>;
  isFocused: boolean;
  onFocus: () => void;
  onActivate: (tabId: string) => void;
  onClose: (tabId: string) => void;
  onCloseTabs: (tabId: string, scope: ClosePreviewTabsScope) => void;
  onPromote: (tabId: string) => void;
  nodeFocusRequest: { tabId: string; nonce: number } | null;
  onNodeFocusRequestHandled: (tabId: string, nonce: number) => void;
  chatOpenRequest: {
    tabId: string;
    position: 'last-user' | 'bottom';
    turn?: string;
    nonce: number;
  } | null;
  onChatOpenRequestHandled: (tabId: string, nonce: number) => void;
  onSplit?: () => void;
  onCloseEmptyGroup?: () => void;
  onNewChat: () => void;
  onNewAgent?: () => void;
  onNewNote?: () => void;
  onNewChildSpace?: () => void;
  onOpenTopics?: () => void;
  tabDropIndicator: TabDropIndicator | null;
  isFullscreen: boolean;
  isStudio?: boolean;
  onToggleFullscreen?: () => void;
  onSwitchToCanvas?: () => void;
  /** Collapses the whole surface; only the last group offers it. */
  onCollapse?: () => void;
};

export function PreviewGroup({
  group,
  workspace,
  adjacentNodeTarget,
  isFocused,
  onFocus,
  onActivate,
  onClose,
  onCloseTabs,
  onPromote,
  nodeFocusRequest,
  onNodeFocusRequestHandled,
  chatOpenRequest,
  onChatOpenRequestHandled,
  onSplit,
  onCloseEmptyGroup,
  onNewChat,
  onNewAgent,
  onNewNote,
  onNewChildSpace,
  onOpenTopics,
  tabDropIndicator,
  isFullscreen,
  isStudio = false,
  onToggleFullscreen,
  onSwitchToCanvas,
  onCollapse,
}: PreviewGroupProps) {
  const { t } = useTranslation();
  const nextRenameNonce = useRef(0);
  const [titleEditorHost, setTitleEditorHost] =
    useState<HTMLSpanElement | null>(null);
  const [chatConnection, setChatConnection] = useState<{
    tabId: string;
    targetKey: string;
    connection: AcpConnectionInfo;
  } | null>(null);
  const handleChatConnectionChange = useCallback<ChatConnectionChangeHandler>(
    (tabId, targetKey, connection) => {
      setChatConnection((current) =>
        connection
          ? { tabId, targetKey, connection }
          : current?.tabId === tabId && current.targetKey === targetKey
            ? null
            : current,
      );
    },
    [],
  );
  const [renameRequest, setRenameRequest] = useState<{
    tabId: string;
    nonce: number;
    targetKey: string;
  } | null>(null);
  const handleRenameRequest = (tabId: string) => {
    // Renaming supersedes a deferred content-focus request for the same tab.
    if (nodeFocusRequest?.tabId === tabId) {
      onNodeFocusRequestHandled(tabId, nodeFocusRequest.nonce);
    }
    onActivate(tabId);
    setRenameRequest({
      tabId,
      nonce: ++nextRenameNonce.current,
      targetKey: previewTargetKey(workspace.tabs[tabId].target),
    });
  };
  const handleRenameRequestHandled = useCallback((nonce: number) => {
    setRenameRequest((current) => (current?.nonce === nonce ? null : current));
  }, []);
  const [activation, setActivation] = useState({
    tabId: group.activeTabId,
    id: 0,
  });
  if (activation.tabId !== group.activeTabId) {
    setActivation({ tabId: group.activeTabId, id: activation.id + 1 });
  }
  const tabs = group.tabIds
    .map((id) => workspace.tabs[id])
    .filter((tab) => tab !== undefined);
  const activeTab = group.activeTabId
    ? workspace.tabs[group.activeTabId]
    : undefined;
  if (
    renameRequest &&
    (!isFocused ||
      activeTab?.id !== renameRequest.tabId ||
      previewTargetKey(activeTab.target) !== renameRequest.targetKey)
  ) {
    setRenameRequest(null);
  }
  const pooledRetainableTabIds = useSpaceDocumentStore(
    useShallow((state) =>
      group.tabIds.filter((tabId) => {
        const tab = workspace.tabs[tabId];
        if (tab?.target.kind !== 'node') return false;
        const nodeId = tab.target.nodeId;
        const node = state.documents[tab.target.canvasId]?.nodes.find(
          (candidate) => candidate.id === nodeId,
        );
        return node !== undefined && canRetainPreviewNode(node);
      }),
    ),
  );
  const retainableTabIds = useCanvasStore(
    useShallow((state) =>
      group.tabIds.flatMap((tabId) => {
        const tab = workspace.tabs[tabId];
        if (!tab) return [];
        if (
          tab.target.kind === 'chat' ||
          tab.target.kind === 'conversation' ||
          tab.target.kind === 'file'
        )
          return [tabId];
        if (tab.target.kind === 'url') return [];
        if (tab.target.canvasId !== state.canvasId)
          return pooledRetainableTabIds.includes(tabId) ? [tabId] : [];
        const nodeId = tab.target.nodeId;
        const node = state.nodes.find((candidate) => candidate.id === nodeId);
        return node && canRetainPreviewNode(node) ? [tabId] : [];
      }),
    ),
  );
  const [browserPdfByTab, setBrowserPdfByTab] = useState<
    Record<string, string>
  >({});
  const handleBrowserPdfActiveChange = useCallback(
    (tabId: string, targetKey: string, active: boolean) => {
      setBrowserPdfByTab((current) => {
        if (active) {
          return current[tabId] === targetKey
            ? current
            : { ...current, [tabId]: targetKey };
        }
        if (!(tabId in current)) return current;
        const next = { ...current };
        delete next[tabId];
        return next;
      });
    },
    [],
  );
  const browserPdfTabIds = new Set(
    group.tabIds.filter((tabId) => {
      const tab = workspace.tabs[tabId];
      return (
        tab !== undefined &&
        browserPdfByTab[tabId] === previewTargetKey(tab.target)
      );
    }),
  );
  const recentChatTabs = useRecentChatTabs();
  const retainedTabs = selectRetainedPreviewTabs(
    group,
    workspace,
    new Set(retainableTabIds),
    browserPdfTabIds,
    recentChatTabs,
  );

  return (
    <section
      aria-label={t('preview.group')}
      data-preview-group-id={group.id}
      // Focus follows interaction so keyboard handlers can ask "am I the
      // focused group" rather than assuming a single instance.
      onFocusCapture={onFocus}
      onPointerDownCapture={onFocus}
      onKeyUpCapture={(event) => {
        if (
          event.key === 'Tab' &&
          activeTab &&
          event.target instanceof Element &&
          event.target.closest('[role="tab"], [role="tabpanel"]')
        )
          rememberPreviewedAgent(activeTab.target);
      }}
      className="flex h-full min-w-0 flex-1 flex-col"
    >
      <PreviewTabStrip
        groupId={group.id}
        tabs={tabs}
        activeTabId={group.activeTabId}
        onActivate={(tabId) => {
          const tab = workspace.tabs[tabId];
          if (tab) rememberPreviewedAgent(tab.target);
          onActivate(tabId);
        }}
        onClose={onClose}
        onCloseTabs={onCloseTabs}
        onPromote={onPromote}
        onRename={handleRenameRequest}
        onTitleEditorHostChange={setTitleEditorHost}
        activeChatConnection={
          activeTab &&
          chatConnection?.tabId === activeTab.id &&
          chatConnection.targetKey === previewTargetKey(activeTab.target)
            ? chatConnection.connection
            : undefined
        }
        onSplit={workspace.groups.length === 1 && onSplit ? onSplit : undefined}
        onCloseEmptyGroup={
          workspace.groups.length > 1 && tabs.length === 0 && onCloseEmptyGroup
            ? onCloseEmptyGroup
            : undefined
        }
        onNewChat={onNewChat}
        onNewAgent={onNewAgent}
        onNewNote={isStudio ? onNewNote : undefined}
        onNewChildSpace={isStudio ? onNewChildSpace : undefined}
        tabDropIndicator={tabDropIndicator}
        isFullscreen={isFullscreen}
        onToggleFullscreen={onToggleFullscreen}
        onSwitchToCanvas={onSwitchToCanvas}
        onCollapse={onCollapse}
      />
      <div
        role="tabpanel"
        onPointerDownCapture={() => {
          if (!activeTab) return;
          rememberPreviewedAgent(activeTab.target);
          usePreviewWorkspaceStore.getState().markTabInteracted(activeTab.id);
        }}
        onKeyDownCapture={() => {
          if (!activeTab) return;
          rememberPreviewedAgent(activeTab.target);
          usePreviewWorkspaceStore.getState().markTabInteracted(activeTab.id);
        }}
        onWheelCapture={() =>
          activeTab &&
          usePreviewWorkspaceStore.getState().markTabInteracted(activeTab.id)
        }
        id={panelElementId(group.id)}
        aria-labelledby={
          activeTab ? tabElementId(group.id, activeTab.id) : undefined
        }
        className="min-h-0 min-w-0 flex-1 overflow-auto"
      >
        {activeTab ? (
          retainedTabs.map((tab) => {
            const targetKey = previewTargetKey(tab.target);
            const isActive = tab.id === activeTab.id;
            return (
              <RetainedPreviewTabScope
                key={`${tab.id}:${targetKey}`}
                tabId={tab.id}
                targetKey={targetKey}
                isActive={isActive}
                onBrowserPdfActiveChange={handleBrowserPdfActiveChange}
              >
                <Activity mode={isActive ? 'visible' : 'hidden'}>
                  <div className="contents" data-preview-active={isActive}>
                    <PreviewRenderer
                      tabId={tab.id}
                      isActive={isActive}
                      activationId={isActive ? activation.id : undefined}
                      target={tab.target}
                      adjacentNodeTarget={
                        isActive ? adjacentNodeTarget : undefined
                      }
                      onClose={() => onClose(tab.id)}
                      onCommit={() => onPromote(tab.id)}
                      renameRequestNonce={
                        isActive && renameRequest?.tabId === tab.id
                          ? renameRequest.nonce
                          : undefined
                      }
                      onRenameRequestHandled={handleRenameRequestHandled}
                      onChatConnectionChange={handleChatConnectionChange}
                      titleEditorHost={
                        isActive &&
                        titleEditorHost?.dataset.previewTitleEditorTabId ===
                          tab.id
                          ? titleEditorHost
                          : null
                      }
                      onRenameKeyboardEnd={() =>
                        document
                          .getElementById(tabElementId(group.id, tab.id))
                          ?.focus({ preventScroll: true })
                      }
                      nodeFocusRequestNonce={
                        isActive && nodeFocusRequest?.tabId === tab.id
                          ? nodeFocusRequest.nonce
                          : undefined
                      }
                      onNodeFocusRequestHandled={(nonce) =>
                        onNodeFocusRequestHandled(tab.id, nonce)
                      }
                      chatOpenRequest={
                        isActive && chatOpenRequest?.tabId === tab.id
                          ? chatOpenRequest
                          : undefined
                      }
                      onChatOpenRequestHandled={(nonce) =>
                        onChatOpenRequestHandled(tab.id, nonce)
                      }
                      hasFocusPriority={isActive && isFocused}
                    />
                  </div>
                </Activity>
              </RetainedPreviewTabScope>
            );
          })
        ) : isStudio && Object.keys(workspace.tabs).length === 0 ? (
          <div
            className="flex h-full flex-col items-center justify-center gap-4 p-6 text-center"
            data-testid="studio-empty-state"
          >
            <div className="max-w-sm space-y-1.5">
              <h3 className="text-fg-default text-base font-semibold">
                {t('studio.emptyTitle')}
              </h3>
              <p className="text-fg-muted text-sm">
                {t('studio.emptyDescription')}
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2">
              {onNewNote && (
                <Button
                  variant="solid"
                  size="md"
                  data-testid="studio-empty-new-note"
                  onClick={onNewNote}
                >
                  <FileText className="h-4 w-4" aria-hidden />
                  {t('studio.newNote')}
                </Button>
              )}
              {onNewAgent && (
                <Button
                  variant="outline"
                  size="md"
                  data-testid="studio-empty-new-agent"
                  onClick={onNewAgent}
                >
                  <Sparkles className="h-4 w-4" aria-hidden />
                  {t('chat.newQuestion')}
                </Button>
              )}
              {onOpenTopics && (
                <Button
                  variant="ghost"
                  size="md"
                  data-testid="studio-empty-browse-topics"
                  onClick={onOpenTopics}
                >
                  <FolderTree className="h-4 w-4" aria-hidden />
                  {t('studio.browseTopics')}
                </Button>
              )}
            </div>
          </div>
        ) : (
          <div className="text-fg-subtle flex h-full items-center justify-center p-6 text-center text-sm">
            {t('preview.emptyGroup')}
          </div>
        )}
      </div>
    </section>
  );
}
