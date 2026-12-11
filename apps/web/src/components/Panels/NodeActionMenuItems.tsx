// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  ArrowRight,
  ArrowUpRight,
  Columns2,
  Download,
  Link,
  PanelRightOpen,
  Pencil,
  SquareArrowRightEnter,
  Trash2,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import {
  DropdownMenuItem,
  DropdownMenuLink,
} from '@/components/Common/DropdownMenu';
import { MENU_SEPARATOR_CLASS } from '@/components/Common/menuStyles';
import { toast } from '@/components/Common/Toast';
import { hasNodePreview } from '@/components/Nodes/previewableNodeTypes';
import {
  canOpenSpacePreviewNode,
  getSpacePreviewTargetId,
  openSpaceShortcutTarget,
} from '@/components/Nodes/spacePreview/spaceShortcutActions';
import { requestCreateChildSpace } from '@/components/Space/createChildSpaceAction';
import { NODE_ICON } from '@/config/nodeIcons';
import {
  getElectronBridge,
  openServerFileInDesktop,
} from '@/hooks/useElectron';
import useCanvasStore from '@/store/canvasStore';
import { usePanelStore } from '@/store/panelStore';
import { openPreviewNode } from '@/store/previewWorkspace/actions';
import { usePreviewWorkspaceStore } from '@/store/previewWorkspace/store';
import { deleteSpaceNodes, useSpaceNodes } from '@/store/spaceDocumentStore';
import { useWorkspaceStore } from '@/store/workspaceStore';
import { openNodePreview } from '@/utils/activateNodeTarget';
import { copyToClipboard } from '@/utils/io/clipboard';
import {
  canDownloadCanvasNode,
  getNodeExternalWebHref,
  triggerCanvasNodeDownload,
} from '@/utils/io/nodeDownload';
import { buildNodeDeepLink } from '@/utils/nodeDeepLink';

import { filterDeletableSidebarNodeIds } from './sidebarMultiSelection';

import type { Node } from '@xyflow/react';

export function canNodeOpenInPreview(
  node: Pick<Node, 'type' | 'data'>,
): boolean {
  if (node.type === 'question') {
    return (
      typeof node.data.threadId === 'string' && node.data.threadId.length > 0
    );
  }
  return hasNodePreview(node.type ?? '');
}

export function openNodeToSide(
  node: Pick<Node, 'id' | 'type' | 'data'>,
  canvasId?: string,
): void {
  const tabId = openPreviewNode(node.id, {
    canvasId,
    transient: false,
    openToSide: true,
    userInitiated: true,
  });
  if (node.type === 'question' && tabId) {
    usePreviewWorkspaceStore.getState().requestChatOpen(tabId, 'bottom');
  }
}

export interface NodeActionMenuItemsProps {
  node: Node;
  canvasId: string;
  canWrite: boolean;
  surface: 'sidebar' | 'tab';
  anchorElement?: HTMLElement | null;
  onRequestRename?: () => void;
  onSelectAction?: () => void;
}

function useCanManageHierarchy(canvasId: string, canWrite: boolean): boolean {
  const activeCanvasId = useCanvasStore((s) => s.canvasId);
  const isStudio = usePanelStore((s) => s.isStudio);
  return (
    canWrite && Boolean(canvasId) && (isStudio || canvasId === activeCanvasId)
  );
}

export function NodeActionMenuItems({
  node,
  canvasId,
  canWrite,
  surface,
  anchorElement,
  onRequestRename,
  onSelectAction,
}: NodeActionMenuItemsProps) {
  const { t } = useTranslation();
  const spaceTitles = useWorkspaceStore((s) => s.spaceTitles);
  const setMoveSelectionDialogOpen = useCanvasStore(
    (s) => s.setMoveSelectionDialogOpen,
  );

  const isSpaceShortcut = node.type === 'spacePreview';
  const spaceTargetId = getSpacePreviewTargetId(node);
  const canOpenSpace =
    isSpaceShortcut && canOpenSpacePreviewNode(node, spaceTitles);
  const tabs = getElectronBridge()?.tabs;
  const canOpenInCurrentDesktopTab =
    isSpaceShortcut && tabs?.context.role === 'space';

  const canOpenSide = surface === 'sidebar' && canNodeOpenInPreview(node);
  const externalHref = getNodeExternalWebHref(node);
  const canDownload = canDownloadCanvasNode(node);

  const canRename = surface === 'sidebar' && Boolean(onRequestRename);

  const canManageHierarchy = useCanManageHierarchy(canvasId, canWrite);
  const canDelete = canWrite;

  const hasManageGroup = canRename || canManageHierarchy || canDelete;

  return (
    <>
      {isSpaceShortcut && (
        <>
          <DropdownMenuItem
            icon={<ArrowRight />}
            disabled={!canOpenSpace}
            onClick={() => {
              onSelectAction?.();
              openSpaceShortcutTarget({
                targetCanvasId: spaceTargetId,
                entryNodeId: node.id,
                sourceCanvasId: canvasId,
              });
            }}
          >
            {t('spacePreview.openSpace')}
          </DropdownMenuItem>
          {canOpenInCurrentDesktopTab && (
            <DropdownMenuItem
              icon={<ArrowUpRight />}
              disabled={!canOpenSpace}
              onClick={() => {
                onSelectAction?.();
                openSpaceShortcutTarget({
                  targetCanvasId: spaceTargetId,
                  entryNodeId: node.id,
                  sourceCanvasId: canvasId,
                  openIn: 'current-tab',
                });
              }}
            >
              {t('spacePreview.openInCurrentTab')}
            </DropdownMenuItem>
          )}
        </>
      )}

      {canOpenSide && (
        <>
          <DropdownMenuItem
            icon={<PanelRightOpen />}
            onClick={() => {
              onSelectAction?.();
              openNodePreview(node, {
                canvasId,
                transient: false,
                userInitiated: true,
              });
            }}
          >
            {t('layers.openAndKeep')}
          </DropdownMenuItem>
          <DropdownMenuItem
            icon={<Columns2 />}
            onClick={() => {
              onSelectAction?.();
              openNodeToSide(node, canvasId);
            }}
          >
            {t('preview.openToSide')}
          </DropdownMenuItem>
        </>
      )}

      {externalHref && (
        <DropdownMenuLink
          to={externalHref}
          target="_blank"
          rel="noopener noreferrer"
          icon={<ArrowUpRight />}
          onClick={(event) => {
            onSelectAction?.();
            if (openServerFileInDesktop(externalHref)) {
              event.preventDefault();
            }
          }}
        >
          {t('toolbar.openOriginalUrl')}
        </DropdownMenuLink>
      )}

      {canDownload && (
        <DropdownMenuItem
          icon={<Download />}
          onClick={() => {
            onSelectAction?.();
            triggerCanvasNodeDownload(node, canvasId);
          }}
        >
          {t('node.download')}
        </DropdownMenuItem>
      )}

      <DropdownMenuItem
        icon={<Link />}
        onClick={() => {
          onSelectAction?.();
          const href = buildNodeDeepLink(
            window.location.origin,
            canvasId,
            node.id,
          );
          void copyToClipboard(href)
            .then(() => {
              toast(t('node.linkCopied'), { tone: 'success' });
            })
            .catch(() => {
              toast(t('node.copyLinkFailed'), { tone: 'danger' });
            });
        }}
      >
        {t('node.copyLink')}
      </DropdownMenuItem>

      {hasManageGroup && (
        <div role="separator" className={MENU_SEPARATOR_CLASS} />
      )}

      {canRename && (
        <DropdownMenuItem
          icon={<Pencil />}
          shortcut="F2"
          onClick={() => {
            onSelectAction?.();
            onRequestRename?.();
          }}
        >
          {t(isSpaceShortcut ? 'spacePreview.rename' : 'node.rename')}
        </DropdownMenuItem>
      )}

      {canManageHierarchy && (
        <>
          <DropdownMenuItem
            icon={<NODE_ICON.spacePreview />}
            onClick={() => {
              onSelectAction?.();
              requestCreateChildSpace(undefined, [node.id], { canvasId });
            }}
          >
            {t('spaceHierarchy.collectAction')}
          </DropdownMenuItem>
          <DropdownMenuItem
            icon={<SquareArrowRightEnter />}
            onClick={() => {
              const targetAnchor = anchorElement ?? null;
              onSelectAction?.();
              setMoveSelectionDialogOpen(
                true,
                targetAnchor,
                [node.id],
                canvasId,
              );
            }}
          >
            {t('moveSelection.action')}
          </DropdownMenuItem>
        </>
      )}

      {canDelete && (
        <DropdownMenuItem
          icon={<Trash2 />}
          className="text-danger-fg"
          onClick={() => {
            onSelectAction?.();
            deleteSpaceNodes(canvasId, [node.id]);
          }}
        >
          {t('actions.delete')}
        </DropdownMenuItem>
      )}
    </>
  );
}

export interface TopicClusterActionMenuItemsProps {
  nodeIds: readonly string[];
  canvasId: string;
  canWrite: boolean;
  anchorElement?: HTMLElement | null;
  onSelectAction?: () => void;
}

export function TopicClusterActionMenuItems({
  nodeIds,
  canvasId,
  canWrite,
  anchorElement,
  onSelectAction,
}: TopicClusterActionMenuItemsProps) {
  const { t } = useTranslation();
  const canManageHierarchy = useCanManageHierarchy(canvasId, canWrite);
  const setMoveSelectionDialogOpen = useCanvasStore(
    (s) => s.setMoveSelectionDialogOpen,
  );

  if (!canManageHierarchy || nodeIds.length === 0) {
    return null;
  }

  return (
    <>
      <DropdownMenuItem
        icon={<NODE_ICON.spacePreview />}
        onClick={() => {
          onSelectAction?.();
          requestCreateChildSpace(undefined, [...nodeIds], { canvasId });
        }}
      >
        {t('spaceHierarchy.collectAction')}
      </DropdownMenuItem>
      <DropdownMenuItem
        icon={<SquareArrowRightEnter />}
        onClick={() => {
          const targetAnchor = anchorElement ?? null;
          onSelectAction?.();
          setMoveSelectionDialogOpen(true, targetAnchor, nodeIds, canvasId);
        }}
      >
        {t('moveSelection.action')}
      </DropdownMenuItem>
    </>
  );
}

export interface BatchNodeActionMenuItemsProps extends TopicClusterActionMenuItemsProps {
  onAfterDelete?: () => void;
}

export function BatchNodeActionMenuItems({
  nodeIds,
  canvasId,
  canWrite,
  anchorElement,
  onSelectAction,
  onAfterDelete,
}: BatchNodeActionMenuItemsProps) {
  const { t } = useTranslation();
  const canManageHierarchy = useCanManageHierarchy(canvasId, canWrite);
  const nodes = useSpaceNodes(canvasId);

  if (!canWrite || !canvasId || nodeIds.length === 0) {
    return null;
  }

  const deletableIds = filterDeletableSidebarNodeIds(nodes, nodeIds);

  return (
    <>
      <TopicClusterActionMenuItems
        nodeIds={nodeIds}
        canvasId={canvasId}
        canWrite={canWrite}
        anchorElement={anchorElement}
        onSelectAction={onSelectAction}
      />
      {canManageHierarchy && (
        <div role="separator" className={MENU_SEPARATOR_CLASS} />
      )}
      <DropdownMenuItem
        icon={<Trash2 />}
        className="text-danger-fg"
        disabled={deletableIds.length === 0}
        onClick={() => {
          if (deletableIds.length === 0) return;
          onSelectAction?.();
          deleteSpaceNodes(canvasId, deletableIds);
          onAfterDelete?.();
        }}
      >
        {t('actions.delete')}
      </DropdownMenuItem>
    </>
  );
}
