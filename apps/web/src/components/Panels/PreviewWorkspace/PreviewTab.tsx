// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * A single tab in a preview group's strip.
 *
 * The title is derived from the target on every render rather than copied
 * onto the tab, so a rename propagates live (§9.1 of the unified preview
 * workspace proposal).
 *
 * The tab itself is a `div` with `role="tab"`: it owns the click and key
 * handling, and the close control is a real `button` inside it. Making the
 * tab a `button` too would nest interactive elements.
 */

import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { Globe, MessageCircle, X } from 'lucide-react';
import { useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { CANVAS_NODE_TYPES, OFFICE_FORMATS } from '@huabu/shared';

import { getNodeIcon } from '@/config/nodeIcons';
import { useConversationAttention } from '@/hooks/useConversationAttention';
import useCanvasStore from '@/store/canvasStore';
import {
  getConversationTitle,
  useConversationTitleStore,
} from '@/store/conversationTitleStore';
import { usePanelStore } from '@/store/panelStore';
import { usePreviewWorkspaceStore } from '@/store/previewWorkspace/store';
import {
  useSpaceCanWrite,
  useSpaceDocumentStore,
  useSpaceNode,
} from '@/store/spaceDocumentStore';
import { useWorkspaceStore } from '@/store/workspaceStore';
import { deviceFileName } from '@/utils/deviceFile';

import { AttentionDot } from '../../Common/AttentionDot';
import { Button } from '../../Common/Button';
import { cn } from '../../Common/cn';
import { DropdownMenu, DropdownMenuItem } from '../../Common/DropdownMenu';
import { MENU_SEPARATOR_CLASS } from '../../Common/menuStyles';
import { Tooltip } from '../../Common/Tooltip';
import {
  buildOfficeFilterKey,
  getFilterKeyLabelKey,
} from '../CanvasLayerPanel/layerFilterKey';
import {
  AcpConnectionDot,
  useAcpConnectionDescription,
  type AcpConnectionInfo,
} from '../ChatPanel/AcpConnectionBadge';
import { NodeActionMenuItems } from '../NodeActionMenuItems';

import type { PreviewTab as PreviewTabModel } from '@/store/previewWorkspace/model';
import type { Node } from '@xyflow/react';

type PreviewTabProps = {
  chatConnection?: AcpConnectionInfo;
  tab: PreviewTabModel;
  groupId: string;
  isActive: boolean;
  /** Ids wiring the tab to its panel for `aria-controls` / `aria-labelledby`. */
  tabElementId: string;
  panelElementId: string;
  onActivate: () => void;
  onClose: () => void;
  onCloseOthers?: () => void;
  onCloseToRight?: () => void;
  onCloseGroup?: () => void;
  /** Promotes a transient tab through its menu action or double-click. */
  onPromote: () => void;
  onRename?: () => void;
  onTitleEditorHostChange?: (element: HTMLSpanElement | null) => void;
  /** Strip-level navigation; the tab owns it because it holds the focus. */
  onNavigate: (e: React.KeyboardEvent) => void;
  /** Marks which edge receives the active drag. */
  dropIndicatorEdge?: 'before' | 'after';
};

type PreviewTabPresentation = {
  node: Node | undefined;
  title: string;
  spaceBadgeTitle?: string;
  accessibleName: string;
  tabDescription: string;
  typeLabel: string;
  Icon: ReturnType<typeof getNodeIcon>;
  canRename: boolean;
};

function usePreviewTabPresentation(
  tab: PreviewTabModel,
): PreviewTabPresentation {
  const { t } = useTranslation();
  const target = tab.target;
  const isStudio = usePanelStore((s) => s.isStudio);
  const studioMode = usePreviewWorkspaceStore((s) => s.mode === 'studio');
  const hasMultipleSpaces = usePreviewWorkspaceStore((s) => {
    const seen = new Set<string>();
    for (const candidate of Object.values(s.workspace.tabs)) {
      if (candidate.target.canvasId) {
        seen.add(candidate.target.canvasId);
        if (seen.size > 1) return true;
      }
    }
    return false;
  });
  const activeCanvasId = useCanvasStore((s) => s.canvasId);
  const rawSpaceTitle = useWorkspaceStore((s) =>
    target.canvasId ? s.spaceTitles[target.canvasId] : undefined,
  );
  const pooledSpaceTitle = useSpaceDocumentStore((s) =>
    target.canvasId ? s.documents[target.canvasId]?.title : undefined,
  );
  const primarySpaceTitle = useCanvasStore((s) =>
    target.canvasId && s.canvasId === target.canvasId
      ? s.canvasTitle
      : undefined,
  );
  const node = useSpaceNode(
    target.kind === 'node' ? target.canvasId : null,
    target.kind === 'node' ? target.nodeId : undefined,
  );
  const isNode = target.kind === 'node';
  const showSpaceContext =
    Boolean(target.canvasId) &&
    (isStudio ||
      studioMode ||
      hasMultipleSpaces ||
      Boolean(activeCanvasId && target.canvasId !== activeCanvasId));
  const resolvedSpaceTitle =
    rawSpaceTitle?.trim() ||
    pooledSpaceTitle?.trim() ||
    primarySpaceTitle?.trim();
  const spaceBadgeTitle =
    showSpaceContext && resolvedSpaceTitle ? resolvedSpaceTitle : undefined;
  const chatTitle = useConversationTitleStore((state) => {
    if (target.kind !== 'chat' && target.kind !== 'conversation')
      return undefined;
    return getConversationTitle(target.canvasId, target.threadId, state).title;
  });
  const label =
    isNode && typeof node?.data.label === 'string' ? node.data.label : '';
  const title = isNode
    ? label || t('node.untitled')
    : target.kind === 'url'
      ? new URL(target.url).host
      : target.kind === 'file'
        ? deviceFileName(target.path)
        : chatTitle || t('chat.newConversation');
  const Icon = isNode
    ? getNodeIcon(node?.type, node?.data)
    : target.kind === 'conversation'
      ? getNodeIcon('question')
      : target.kind === 'url'
        ? Globe
        : target.kind === 'file'
          ? getNodeIcon('fileReference')
          : MessageCircle;
  const accessibleName = isNode
    ? `${title} (${node?.type ?? 'node'})`
    : target.kind === 'url'
      ? target.url
      : target.kind === 'file'
        ? target.path
        : title;
  const nodeType =
    target.kind === 'conversation'
      ? 'question'
      : CANVAS_NODE_TYPES.find((type) => type === node?.type);
  const officeFormat = OFFICE_FORMATS.find(
    (format) => format === node?.data.format,
  );
  const typeLabel =
    target.kind === 'chat'
      ? t('preview.chatTab')
      : target.kind === 'url'
        ? t('layers.filterLabels.web')
        : target.kind === 'file'
          ? t('files.file')
          : nodeType
            ? t(
                getFilterKeyLabelKey(
                  nodeType === 'office' && officeFormat
                    ? buildOfficeFilterKey(officeFormat)
                    : nodeType,
                ),
              )
            : t('preview.nodeUnavailable');

  return {
    node,
    title,
    spaceBadgeTitle,
    accessibleName,
    tabDescription:
      target.kind === 'url'
        ? target.url
        : target.kind === 'file'
          ? target.path
          : title,
    typeLabel,
    Icon,
    canRename:
      target.kind === 'chat' || target.kind === 'conversation' || !!node,
  };
}

export function PreviewTabDragOverlay({ tab }: { tab: PreviewTabModel }) {
  const { title, Icon } = usePreviewTabPresentation(tab);

  return (
    <div
      data-testid="preview-tab-drag-overlay"
      className={cn(
        'bg-bg-default text-fg-default flex h-7 max-w-80 min-w-20 items-center gap-1.5 rounded-lg px-2 text-sm shadow-md',
        tab.transient && 'italic',
      )}
    >
      {Icon && <Icon size={14} className="shrink-0" />}
      <span className="max-w-full min-w-0 shrink truncate">{title}</span>
      <X size={14} className="ml-auto shrink-0" aria-hidden="true" />
    </div>
  );
}

export function PreviewTab({
  chatConnection,
  tab,
  groupId,
  isActive,
  tabElementId,
  panelElementId,
  onActivate,
  onClose,
  onCloseOthers,
  onCloseToRight,
  onCloseGroup,
  onPromote,
  onRename,
  onTitleEditorHostChange,
  onNavigate,
  dropIndicatorEdge,
}: PreviewTabProps) {
  const { t } = useTranslation();
  const connectionDescription = useAcpConnectionDescription(chatConnection);
  const attention = useConversationAttention(
    tab.target.kind === 'node'
      ? { nodeId: tab.target.nodeId }
      : tab.target.kind === 'chat' || tab.target.kind === 'conversation'
        ? { threadId: tab.target.threadId }
        : {},
  );
  const [menuOpen, setMenuOpen] = useState(false);
  const canWrite = useSpaceCanWrite(tab.target.canvasId);
  const tabTriggerRef = useRef<HTMLDivElement | null>(null);
  const renameLabel = t(
    tab.target.kind === 'chat' ? 'chat.renameTitle' : 'node.rename',
  );
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({
    id: tab.id,
    data: { type: 'preview-tab', groupId, tabId: tab.id },
  });
  const setTabElementRef = useCallback(
    (element: HTMLDivElement | null) => {
      tabTriggerRef.current = element;
      setNodeRef(element);
    },
    [setNodeRef],
  );
  const {
    node,
    title,
    spaceBadgeTitle,
    accessibleName,
    tabDescription,
    typeLabel,
    Icon,
    canRename,
  } = usePreviewTabPresentation(tab);
  const canRequestRename = !!onRename && canRename;

  return (
    <>
      <Tooltip
        content={
          <div className="max-w-72 space-y-1 py-0.5 wrap-anywhere">
            <div
              data-testid="preview-tooltip-title"
              className="text-[13px] leading-snug font-semibold"
            >
              {tabDescription}
            </div>
            <div
              data-testid="preview-tooltip-meta"
              className="flex flex-wrap items-center gap-x-1.5 text-[11px] leading-relaxed opacity-80"
            >
              <span>{typeLabel}</span>
              {spaceBadgeTitle && (
                <>
                  <span
                    aria-hidden
                    className="h-2.5 border-l border-current opacity-40"
                  />
                  <span>{spaceBadgeTitle}</span>
                </>
              )}
              {connectionDescription && (
                <>
                  <span
                    aria-hidden
                    className="h-2.5 border-l border-current opacity-40"
                  />
                  <span>{connectionDescription}</span>
                </>
              )}
            </div>
            {tab.transient && (
              <div
                data-testid="preview-tooltip-hint"
                className="pt-1 text-[11px] leading-relaxed opacity-70"
              >
                {t('preview.transientTabDescription')}
              </div>
            )}
          </div>
        }
        contentClassName={menuOpen ? 'hidden' : undefined}
        placement="bottom"
        wrapperClassName={cn(
          'preview-tab-slot',
          isActive && 'preview-tab-slot-active',
        )}
      >
        <DropdownMenu
          floating
          aria-label={title}
          placement="bottom-start"
          open={menuOpen}
          onOpenChange={setMenuOpen}
          triggerWrapperClassName="flex min-w-0 flex-1"
          trigger={
            <div
              ref={setTabElementRef}
              {...attributes}
              {...listeners}
              role="tab"
              id={tabElementId}
              aria-selected={isActive}
              aria-controls={panelElementId}
              aria-label={
                tab.transient
                  ? `${accessibleName}. ${t('preview.transientTabDescription')}`
                  : accessibleName
              }
              tabIndex={isActive ? 0 : -1}
              data-preview-tab-id={tab.id}
              aria-haspopup="menu"
              aria-keyshortcuts={canRequestRename ? 'F2' : undefined}
              onContextMenu={(event) => {
                if (isDragging || event.target instanceof HTMLInputElement)
                  return;
                event.preventDefault();
                event.stopPropagation();
                setMenuOpen(true);
              }}
              onClick={(event) => {
                event.preventDefault();
                onActivate();
              }}
              onDoubleClick={() => {
                if (tab.transient) onPromote();
              }}
              onKeyDown={(e) => {
                if (e.target !== e.currentTarget) return;
                if (isDragging) return;
                if (canRequestRename && e.key === 'F2') {
                  e.preventDefault();
                  e.stopPropagation();
                  onRename?.();
                  return;
                }
                if (
                  e.key === 'ContextMenu' ||
                  (e.shiftKey && e.key === 'F10')
                ) {
                  e.preventDefault();
                  e.stopPropagation();
                  setMenuOpen(true);
                  return;
                }
                listeners?.onKeyDown?.(e);
                if (e.defaultPrevented) return;
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onActivate();
                  return;
                }
                onNavigate(e);
              }}
              style={{
                transform: CSS.Transform.toString(transform),
                transition,
                zIndex: isDragging ? 1 : undefined,
              }}
              className={cn(
                'group relative flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-2 text-sm',
                'focus-visible:outline-info focus-visible:outline-1 focus-visible:-outline-offset-2',
                isActive
                  ? 'bg-bg-default text-fg-default font-medium'
                  : 'text-fg-muted hover:bg-hover hover:text-fg-default',
                // Italic marks the reusable inspection slot, per §9.2.
                tab.transient && 'italic',
                isDragging && 'opacity-30',
                dropIndicatorEdge === 'before' &&
                  'before:bg-info before:absolute before:inset-y-1 before:left-0 before:z-10 before:w-0.5 before:rounded-full',
                dropIndicatorEdge === 'after' &&
                  'after:bg-info after:absolute after:inset-y-1 after:right-0 after:z-10 after:w-0.5 after:rounded-full',
              )}
            >
              {Icon && (
                <span className="relative inline-flex shrink-0">
                  <Icon size={14} aria-hidden data-testid="preview-tab-icon" />
                  {attention && (
                    <AttentionDot
                      kind={attention}
                      className="ring-bg-default -top-0.5 -right-0.5 ring-2"
                    />
                  )}
                  {chatConnection && (
                    <AcpConnectionDot
                      status={chatConnection.status}
                      className="ring-bg-default absolute -right-0.5 -bottom-0.5 ring-2"
                    />
                  )}
                </span>
              )}
              <span className="preview-tab-title flex min-w-0 flex-1 items-center leading-5">
                <span
                  data-testid="preview-tab-title"
                  className="max-w-full min-w-0 shrink-0 grow truncate"
                >
                  {title}
                </span>
                {spaceBadgeTitle && (
                  <span className="min-w-0 overflow-hidden">
                    <span
                      data-testid="preview-tab-space"
                      className="text-fg-subtle ml-1.5 block max-w-24 truncate text-[11px] font-normal"
                    >
                      {spaceBadgeTitle}
                    </span>
                  </span>
                )}
              </span>
              <span
                ref={onTitleEditorHostChange}
                data-preview-title-editor-tab-id={tab.id}
                className="preview-tab-editor min-w-0 flex-1 empty:hidden"
              />
              <div
                data-testid="preview-tab-actions"
                className="preview-tab-actions ml-auto flex shrink-0 items-center gap-0"
              >
                <Button
                  variant="ghost"
                  iconOnly
                  size="sm"
                  title={t('actions.close')}
                  aria-label={t('preview.closeTab', { title })}
                  tooltipPlacement="bottom"
                  tooltipWrapperClassName="inline-flex"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    onClose();
                  }}
                  className="rounded p-0.5 [&_svg]:h-3.5 [&_svg]:w-3.5"
                >
                  <X size={14} />
                </Button>
              </div>
            </div>
          }
        >
          <div
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget))
                setMenuOpen(false);
            }}
          >
            {canRequestRename && (
              <DropdownMenuItem
                shortcut="F2"
                onClick={(event) => {
                  event.stopPropagation();
                  setMenuOpen(false);
                  onRename?.();
                }}
              >
                {renameLabel}
              </DropdownMenuItem>
            )}
            {tab.transient && (
              <DropdownMenuItem
                onClick={() => {
                  setMenuOpen(false);
                  onPromote();
                  document
                    .getElementById(tabElementId)
                    ?.focus({ preventScroll: true });
                }}
              >
                {t('preview.keepTab')}
              </DropdownMenuItem>
            )}
            {(canRequestRename || tab.transient) && (
              <div role="separator" className={MENU_SEPARATOR_CLASS} />
            )}
            {tab.target.kind === 'node' && node && (
              <>
                <NodeActionMenuItems
                  node={node}
                  canvasId={tab.target.canvasId}
                  canWrite={canWrite}
                  surface="tab"
                  anchorElement={tabTriggerRef.current}
                  onSelectAction={() => setMenuOpen(false)}
                />
                <div role="separator" className={MENU_SEPARATOR_CLASS} />
              </>
            )}
            <DropdownMenuItem
              onClick={() => {
                setMenuOpen(false);
                onClose();
              }}
            >
              {t('actions.close')}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={!onCloseOthers}
              onClick={() => {
                setMenuOpen(false);
                onCloseOthers?.();
              }}
            >
              {t('preview.closeOtherTabs')}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={!onCloseToRight}
              onClick={() => {
                setMenuOpen(false);
                onCloseToRight?.();
              }}
            >
              {t('preview.closeTabsToRight')}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={!onCloseGroup}
              onClick={() => {
                setMenuOpen(false);
                onCloseGroup?.();
              }}
            >
              {t('preview.closeGroupTabs')}
            </DropdownMenuItem>
          </div>
        </DropdownMenu>
      </Tooltip>
    </>
  );
}
