// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import clsx from 'clsx';
import {
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  ChevronRight,
  TableOfContents,
  X,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';

import { isFileReference } from '@huabu/shared';
import { isNodeProperties } from '@huabu/shared/canvas-engine';

import { Button } from '@/components/Common/Button';
import { PDFNotesButton } from '@/components/Nodes/pdf/PDFNotesButton';
import { hasInPreviewSearch } from '@/components/Nodes/previewableNodeTypes';
import { usePreviewCanvasId } from '@/components/Nodes/PreviewSpaceContext';
import { NodeProperties } from '@/components/Nodes/properties/NodeProperties';
import { propertyTagOptions } from '@/components/Nodes/properties/propertyTagOptions';
import { getNodeIcon } from '@/config/nodeIcons.ts';
import { formatShortcutById, matchesShortcut } from '@/config/shortcuts.ts';
import {
  canStartEditing,
  showEditLockedHint,
  useEditLockHolder,
} from '@/store/canvasPresence/editLock';
import {
  commitSpaceNodeProperties,
  getSpaceSnapshot,
  tryRenameSpaceNode,
  updateSpaceNodeData,
  useSpaceCanWrite,
  useSpaceEdges,
  useSpaceIsLoading,
  useSpaceNodes,
} from '@/store/spaceDocumentStore';
import { isPdfDevicePath } from '@/utils/deviceFile';

import {
  getExpandedNodeNeighbors,
  isExpandedNodeNavigationBlocked,
  type ExpandedNodeDirection,
} from './navigation';
import { PreviewSearchBody } from './PreviewSearchBody';
import { useSwipeNavigation } from './swipeNavigation';
import useCanvasStore from '../../../store/canvasStore.ts';
import { useChatStore } from '../../../store/chatStore.ts';
import {
  closeActivePreviewNode,
  openPreviewNode,
} from '../../../store/previewWorkspace/actions.ts';
import { nodePreviewViewKey } from '../../../store/previewWorkspace/scrollMemory.ts';
import {
  selectActiveNodeId,
  usePreviewWorkspaceStore,
} from '../../../store/previewWorkspace/store.ts';
import { DropdownMenu, DropdownMenuItem } from '../../Common/DropdownMenu.tsx';
import { InlineEditableTitle } from '../../Common/InlineEditableTitle';
import {
  MENU_GROUP_CLASS,
  MENU_SECTION_LABEL_CLASS,
} from '../../Common/menuStyles';
import { NodePreviewContent } from '../../Nodes/NodePreviewContent.tsx';
import { PreviewHeaderButton } from '../../Nodes/PreviewHeaderButton';
import { PreviewHeaderSlotContext } from '../../Nodes/PreviewHeaderSlot.tsx';

import type { Node } from '@xyflow/react';

/* ------------------------------------------------------------------ */
/*  ExpandedNodePanel – inline panel that sits beside the canvas.      */
/* ------------------------------------------------------------------ */

type ExpandedNodePanelProps = {
  /** Owning Space ID for this node preview; defaults to PreviewSpaceContext. */
  canvasId?: string;
  /**
   * Node to show. Omitted by the single-panel layout, which falls back to
   * the focused group's active tab.
   */
  nodeId?: string;
  /** Closes this instance; defaults to closing the focused group's tab. */
  onClose?: () => void;
  /** Reports a persistent node mutation to the owning preview surface. */
  onCommit?: () => void;
  /** One-shot request to focus this tab's editable node surface. */
  nodeFocusRequestNonce?: number;
  onNodeFocusRequestHandled?: (nonce: number) => void;
  /** Uses the compact chrome shared by Preview Workspace renderers. */
  embedded?: boolean;
  /** Preview tabs own the display title; keep editing and content actions. */
  hideDuplicateTitle?: boolean;
  titleEditorHost?: HTMLElement | null;
  renameRequestNonce?: number;
  onRenameRequestHandled?: (nonce: number) => void;
  onRenameKeyboardEnd?: () => void;
  /**
   * Whether this instance owns the window-level shortcuts. With two panes
   * mounted only the focused group's may, or Escape would close both
   * (§14, leak L10).
   */
  hasFocusPriority?: boolean;
};

type ConnectedNodeMenuProps = {
  groups: Array<{
    direction: ExpandedNodeDirection;
    label: string;
    neighbors: Node[];
    shortcut?: string;
  }>;
  open: boolean;
  focusDirection: ExpandedNodeDirection | null;
  title: string;
  menuLabel: string;
  untitledLabel: string;
  onOpenChange: (open: boolean) => void;
  onSelect: (nodeId: string) => void;
};

const ConnectedNodeMenu = ({
  groups,
  open,
  focusDirection,
  title,
  menuLabel,
  untitledLabel,
  onOpenChange,
  onSelect,
}: ConnectedNodeMenuProps) => {
  const contentRef = useRef<HTMLDivElement>(null);

  return (
    <DropdownMenu
      aria-label={menuLabel}
      open={open}
      onOpenChange={onOpenChange}
      onOpenAutoFocus={
        focusDirection
          ? () => {
              const item = contentRef.current?.querySelector<HTMLElement>(
                '[data-menu-initial-focus]',
              );
              item?.focus({ preventScroll: true });
              item?.scrollIntoView({ block: 'nearest' });
            }
          : undefined
      }
      align="bottom-left"
      className="min-w-56"
      trigger={
        <PreviewHeaderButton
          title={title}
          aria-label={title}
          aria-haspopup="menu"
          tooltipWrapperClassName="inline-flex shrink-0"
          className="shrink-0"
        >
          <TableOfContents />
        </PreviewHeaderButton>
      }
    >
      <div ref={contentRef}>
        {groups.map((group) => {
          return (
            <div key={group.direction} className={MENU_GROUP_CLASS}>
              <div
                className={clsx(
                  MENU_SECTION_LABEL_CLASS,
                  'flex items-center justify-between gap-4',
                )}
              >
                <span>{group.label}</span>
                {group.shortcut &&
                  (group.direction === 'incoming' ? (
                    <ArrowLeft
                      size={14}
                      style={{ strokeWidth: 2 }}
                      className="text-fg-muted shrink-0"
                      aria-label={group.shortcut}
                    />
                  ) : group.direction === 'outgoing' ? (
                    <ArrowRight
                      size={14}
                      style={{ strokeWidth: 2 }}
                      className="text-fg-muted shrink-0"
                      aria-label={group.shortcut}
                    />
                  ) : (
                    <span className="text-fg-muted text-xs">
                      {group.shortcut}
                    </span>
                  ))}
              </div>
              {group.neighbors.map((neighbor, index) => {
                const NodeTypeIcon = getNodeIcon(neighbor.type, neighbor.data);
                const label =
                  typeof neighbor.data.label === 'string' && neighbor.data.label
                    ? neighbor.data.label
                    : untitledLabel;
                return (
                  <DropdownMenuItem
                    key={neighbor.id}
                    icon={<NodeTypeIcon size={13} />}
                    data-menu-initial-focus={
                      group.direction === focusDirection && index === 0
                        ? ''
                        : undefined
                    }
                    onClick={() => {
                      onSelect(neighbor.id);
                    }}
                  >
                    {label}
                  </DropdownMenuItem>
                );
              })}
            </div>
          );
        })}
      </div>
    </DropdownMenu>
  );
};

export const ExpandedNodePanel = ({
  canvasId: canvasIdProp,
  nodeId,
  onClose,
  onCommit,
  nodeFocusRequestNonce,
  onNodeFocusRequestHandled,
  embedded = false,
  hideDuplicateTitle = false,
  titleEditorHost,
  renameRequestNonce,
  onRenameRequestHandled,
  onRenameKeyboardEnd,
  hasFocusPriority = true,
}: ExpandedNodePanelProps = {}) => {
  const { t } = useTranslation();
  const contextCanvasId = usePreviewCanvasId();
  const activeCanvasId = useCanvasStore((s) => s.canvasId);
  const canvasId = canvasIdProp ?? contextCanvasId;
  const isPrimaryCanvas = Boolean(canvasId && canvasId === activeCanvasId);
  // Canvas Store State
  const focusedGroupNodeId = usePreviewWorkspaceStore(selectActiveNodeId);
  const expandedNodeId = nodeId ?? focusedGroupNodeId;
  const closeExpandedCanvas = onClose ?? closeActivePreviewNode;
  const nodes = useSpaceNodes(canvasId);
  const edges = useSpaceEdges(canvasId);
  const canWrite = useSpaceCanWrite(canvasId);
  const isSpaceLoading = useSpaceIsLoading(canvasId);
  // One editor at a time: while another page is editing this node the
  // preview is read-only here and its title cannot be edited.
  const primaryEditLockHolder = useEditLockHolder(
    isPrimaryCanvas ? expandedNodeId : null,
  );
  const editLockHolder = isPrimaryCanvas ? primaryEditLockHolder : null;
  const editLockLabel = editLockHolder
    ? editLockHolder.displayName?.trim() ||
      editLockHolder.label.trim() ||
      t('canvasPresence.anotherDevice')
    : null;
  // An explicit choice for one node; other nodes follow the default below.
  const [propertiesChoice, setPropertiesChoice] = useState<{
    nodeId: string;
    open: boolean;
  } | null>(null);
  const propertiesRegionId = useId();
  const propertiesRegionRef = useRef<HTMLDivElement>(null);
  const revealProperties = useRef(false);

  const node = useMemo(() => {
    if (!expandedNodeId) return null;
    return nodes.find((n) => n.id === expandedNodeId) ?? null;
  }, [expandedNodeId, nodes]);
  // Properties start open when the node has some as it is opened. The answer
  // is latched per node: properties written later (an agent filling in a
  // paper being read) must not pop the list open and push the pages down.
  const hasProperties =
    isNodeProperties(node?.data.properties) &&
    Object.keys(node.data.properties).length > 0;
  const propertiesKey = node ? `${canvasId}:${node.id}` : null;
  const [propertiesDefault, setPropertiesDefault] = useState<{
    key: string;
    open: boolean;
  } | null>(null);
  if (propertiesKey && propertiesDefault?.key !== propertiesKey)
    setPropertiesDefault({ key: propertiesKey, open: hasProperties });
  const propertiesOpen =
    propertiesChoice?.nodeId === expandedNodeId
      ? propertiesChoice.open
      : propertiesDefault?.key === propertiesKey
        ? propertiesDefault.open
        : hasProperties;
  useLayoutEffect(() => {
    // Only an explicit expand scrolls; a default-open PDF keeps its position.
    if (!revealProperties.current) return;
    revealProperties.current = false;
    if (propertiesOpen && node?.type === 'pdf') {
      propertiesRegionRef.current?.scrollIntoView({ block: 'start' });
    }
  }, [propertiesOpen, node?.type]);
  const incomingNeighbors = useMemo(
    () =>
      expandedNodeId
        ? getExpandedNodeNeighbors(nodes, edges, expandedNodeId, 'incoming')
        : [],
    [edges, expandedNodeId, nodes],
  );
  const outgoingNeighbors = useMemo(
    () =>
      expandedNodeId
        ? getExpandedNodeNeighbors(nodes, edges, expandedNodeId, 'outgoing')
        : [],
    [edges, expandedNodeId, nodes],
  );
  const undirectedNeighbors = useMemo(
    () =>
      expandedNodeId
        ? getExpandedNodeNeighbors(nodes, edges, expandedNodeId, 'undirected')
        : [],
    [edges, expandedNodeId, nodes],
  );
  const sourceShortcut = formatShortcutById('node.navigateUpstream');
  const destinationShortcut = formatShortcutById('node.navigateDownstream');
  const connectedNodeGroups = useMemo(
    () =>
      [
        {
          direction: 'incoming' as const,
          label: t('node.sourceNodes'),
          neighbors: incomingNeighbors,
          shortcut: sourceShortcut,
        },
        {
          direction: 'undirected' as const,
          label: t('node.neighborNodes'),
          neighbors: undirectedNeighbors,
        },
        {
          direction: 'outgoing' as const,
          label: t('node.destinationNodes'),
          neighbors: outgoingNeighbors,
          shortcut: destinationShortcut,
        },
      ].filter((group) => group.neighbors.length > 0),
    [
      destinationShortcut,
      incomingNeighbors,
      outgoingNeighbors,
      sourceShortcut,
      t,
      undirectedNeighbors,
    ],
  );
  const [openNeighborDirection, setOpenNeighborDirection] =
    useState<ExpandedNodeDirection | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const selectNeighbor = useCallback(
    (neighborId: string) => {
      setOpenNeighborDirection(null);
      // Connected-node navigation browses, so it reuses the group's
      // inspection slot rather than appending a tab (§9.2).
      openPreviewNode(neighborId, { canvasId, transient: true });
      panelRef.current?.focus({ preventScroll: true });
    },
    [canvasId],
  );

  // Shared by the arrow shortcuts and the touch swipe. Returns whether the
  // direction had anywhere to go, so callers can leave the input untouched.
  const navigateDirection = useCallback(
    (direction: ExpandedNodeDirection) => {
      const neighbors =
        direction === 'incoming' ? incomingNeighbors : outgoingNeighbors;
      if (neighbors.length === 0) return false;
      if (neighbors.length === 1) {
        selectNeighbor(neighbors[0].id);
      } else {
        setOpenNeighborDirection(direction);
      }
      return true;
    },
    [incomingNeighbors, outgoingNeighbors, selectNeighbor],
  );

  useEffect(() => {
    setOpenNeighborDirection(null);
  }, [expandedNodeId]);

  const activeItem = useMemo(() => {
    if (!expandedNodeId || !node) return null;
    return {
      type: node.type || 'text',
      data: node.data as Record<string, unknown>,
      close: closeExpandedCanvas,
    };
  }, [expandedNodeId, node, closeExpandedCanvas]);

  // If the node was removed while expanded, close the panel.
  useEffect(() => {
    if (expandedNodeId && !node && !isSpaceLoading) {
      closeExpandedCanvas();
    }
  }, [closeExpandedCanvas, expandedNodeId, isSpaceLoading, node]);

  // Global Escape key handler.
  // Bubble phase (no capture flag) so child components (e.g. inline editor menus)
  // can call stopPropagation() to handle Escape themselves without closing the
  // panel. Note: Escape inside a cross-origin iframe won't reach this handler
  // due to browser security boundaries – that's an acceptable limitation.
  useEffect(() => {
    if (!activeItem || !hasFocusPriority) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        activeItem.close();
        return;
      }
      if (isExpandedNodeNavigationBlocked(e.target)) {
        return;
      }

      const direction = matchesShortcut(e, 'node.navigateUpstream')
        ? 'incoming'
        : matchesShortcut(e, 'node.navigateDownstream')
          ? 'outgoing'
          : null;
      if (!direction) return;

      if (navigateDirection(direction)) e.preventDefault();
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeItem, navigateDirection, hasFocusPriority]);

  // Scroll container of the preview body. Stored in component state
  // (not a plain ref) so that mounting the div triggers a re-render —
  // `InPreviewSearchBar` receives this as a prop and would otherwise
  // be stuck with `null` on first open, since a plain ref update does
  // not propagate to children. Matches the pattern used for
  // `headerSlotEl` below.
  const [previewBodyEl, setPreviewBodyEl] = useState<HTMLDivElement | null>(
    null,
  );

  // Touch equivalent of the upstream/downstream arrow keys. Left off when there
  // is nowhere to go, so isolated nodes keep the browser's fast-path scrolling
  // instead of paying for a non-passive touchmove listener.
  useSwipeNavigation(
    previewBodyEl,
    activeItem && (incomingNeighbors.length > 0 || outgoingNeighbors.length > 0)
      ? navigateDirection
      : undefined,
  );

  const setSelectionAttachment = useChatStore((s) => s.setSelectionAttachment);

  // Slot element rendered in the header bar. Nested previews use the
  // `PreviewHeaderSlot` context + `createPortal` to render their own
  // action buttons here. `useState` (instead of a plain ref) gives us
  // a re-render once the element mounts so portal consumers wake up.
  // Portalled buttons are responsible for setting their own
  // `tooltipPlacement="bottom"` — the header sits flush against the top
  // of the panel, so the default `'top'` tooltip would escape upward.
  const [headerSlotEl, setHeaderSlotEl] = useState<HTMLDivElement | null>(null);
  const [leadingHeaderSlotEl, setLeadingHeaderSlotEl] =
    useState<HTMLDivElement | null>(null);
  const headerSlotValue = useMemo(
    () => ({ el: headerSlotEl, leadingEl: leadingHeaderSlotEl }),
    [headerSlotEl, leadingHeaderSlotEl],
  );

  // ─── Inline title editor ─────────────────────────────────────────
  // Single source of truth for the displayed label, regardless of
  // whether the surface is a canvas-node (editable) or a preview
  // (read-only). Effects below sync the draft to the live label
  // whenever we're not actively editing — covers external renames
  // (e.g. via the layer tree) and switches between expanded nodes.
  const liveLabel = useMemo(() => {
    if (!node) return '';
    return typeof node.data.label === 'string' ? node.data.label : '';
  }, [node]);
  const [isEditingTitle, setIsEditingTitle] = useState(false);
  const [draftTitle, setDraftTitle] = useState(liveLabel);
  const handledRenameNonce = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (isEditingTitle) return;
    setDraftTitle(liveLabel);
  }, [liveLabel, isEditingTitle]);

  // Always exit edit mode when the underlying expanded item changes,
  // so an unsubmitted draft never leaks onto the next node's title.
  useEffect(() => {
    setIsEditingTitle(false);
  }, [expandedNodeId, canWrite]);

  useEffect(() => {
    if (
      renameRequestNonce === undefined ||
      handledRenameNonce.current === renameRequestNonce ||
      !expandedNodeId ||
      !activeItem
    )
      return;
    handledRenameNonce.current = renameRequestNonce;
    onRenameRequestHandled?.(renameRequestNonce);
    if (!canWrite || (isPrimaryCanvas && !canStartEditing(expandedNodeId)))
      return;
    setDraftTitle(liveLabel);
    setIsEditingTitle(true);
  }, [
    renameRequestNonce,
    expandedNodeId,
    activeItem,
    liveLabel,
    onRenameRequestHandled,
    canWrite,
    isPrimaryCanvas,
  ]);

  // Listen for text selection inside the panel and auto-attach as pending
  const handleSelectionChange = useCallback(() => {
    const sel = window.getSelection();

    // If selection is collapsed (e.g. user clicked elsewhere like chat input),
    // only clear if the focus is still inside this panel — otherwise keep the
    // attachment so the user can type in chat input without losing it.
    if (!sel || sel.isCollapsed || !panelRef.current) {
      const active = document.activeElement;
      if (active && panelRef.current?.contains(active)) {
        setSelectionAttachment(null);
      }
      return;
    }

    // Check that the selection is inside this panel
    const anchor = sel.anchorNode;
    if (!anchor || !panelRef.current.contains(anchor)) {
      return;
    }

    const text = sel.toString().trim();
    if (!text) {
      setSelectionAttachment(null);
      return;
    }

    setSelectionAttachment({
      type: 'text',
      source: 'excerpt',
      originNodeId: expandedNodeId ?? undefined,
      content: text,
      label: text.length > 12 ? text.slice(0, 12) + '…' : text,
    });
  }, [setSelectionAttachment, expandedNodeId]);

  useEffect(() => {
    document.addEventListener('selectionchange', handleSelectionChange);
    return () => {
      document.removeEventListener('selectionchange', handleSelectionChange);
      const chat = useChatStore.getState();
      if (chat.selectionAttachment?.originNodeId === expandedNodeId) {
        chat.setSelectionAttachment(null);
      }
    };
  }, [expandedNodeId, handleSelectionChange]);

  if (!activeItem) return null;

  const canEditTitle = !!expandedNodeId && canWrite;
  const commitTitle = () => {
    if (
      !canEditTitle ||
      !expandedNodeId ||
      !getSpaceSnapshot(canvasId).canWrite
    ) {
      setIsEditingTitle(false);
      setDraftTitle(liveLabel);
      return;
    }
    const next = draftTitle.trim();
    if (!next || next === liveLabel.trim()) {
      setIsEditingTitle(false);
      setDraftTitle(liveLabel);
      return;
    }
    void tryRenameSpaceNode(canvasId, expandedNodeId, next).then((ok) => {
      if (ok) onCommit?.();
      else setDraftTitle(liveLabel);
    });
    setIsEditingTitle(false);
  };

  // Search node id — the find bar's scope dispatcher (see
  // `useGlobalSearchHotkey`) requires a non-empty value to open the
  // in-preview find bar. Non-text previews omit `data-search-node-id` so
  // Ctrl+F / Cmd+F falls back to Canvas search instead of showing 0/0.
  const previewNodeId = expandedNodeId ?? '';
  const supportsInPreviewSearch =
    Boolean(previewNodeId) && hasInPreviewSearch(activeItem.type);
  const searchableNodeId = supportsInPreviewSearch ? previewNodeId : null;
  const requiresSearchAdapter =
    activeItem.type === 'pdf' ||
    (activeItem.type === 'fileReference' &&
      isFileReference(activeItem.data.fileReference) &&
      isPdfDevicePath(activeItem.data.fileReference.path));
  const supportsProperties = node?.type === 'pdf' || node?.type === 'note';
  const properties = isNodeProperties(node?.data.properties)
    ? node.data.properties
    : undefined;
  const propertyDisplayKeys = Array.isArray(node?.data.propertyDisplayKeys)
    ? node.data.propertyDisplayKeys.filter(
        (key): key is string => typeof key === 'string',
      )
    : [];
  const propertiesPanel =
    supportsProperties && expandedNodeId ? (
      <div
        id={propertiesRegionId}
        ref={propertiesRegionRef}
        hidden={!propertiesOpen}
        className={
          activeItem.type === 'pdf'
            ? undefined
            : 'max-h-[40%] shrink-0 overflow-y-auto'
        }
      >
        <NodeProperties
          key={`${canvasId}:${expandedNodeId}`}
          properties={properties}
          displayKeys={propertyDisplayKeys}
          // Properties are saved with the node's content and share its
          // revision, so editing them is editing the node: while another
          // page edits it they are read-only here, like its body and title.
          readOnly={!canWrite || editLockHolder !== null}
          tagOptions={(name) =>
            propertyTagOptions(getSpaceSnapshot(canvasId).nodes, name)
          }
          onSave={async (patch) => {
            if (
              await commitSpaceNodeProperties(canvasId, expandedNodeId, patch)
            )
              onCommit?.();
          }}
        />
      </div>
    ) : null;

  return (
    <div
      ref={panelRef}
      tabIndex={-1}
      data-search-scope="node"
      data-search-node-id={searchableNodeId ?? undefined}
      className={`bg-surface flex h-full w-full flex-col overflow-hidden ${embedded ? '' : 'border-edge-default border-l'}`}
    >
      {/* Header bar */}
      <div
        data-testid="expanded-node-header"
        className={clsx(
          'bg-surface flex shrink-0 items-center justify-between px-2.5',
          embedded ? 'h-9 gap-2' : 'border-edge-default h-12 gap-3 border-b',
          embedded &&
            hideDuplicateTitle &&
            !supportsProperties &&
            connectedNodeGroups.length === 0 &&
            '[&:not(:has([data-preview-header-actions]:not(:empty),[data-preview-header-leading-actions]:not(:empty)))]:hidden',
        )}
      >
        {/* Left: connected-node navigation and the shared inline title. */}
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {connectedNodeGroups.length > 0 && (
            // Match the tab's 14px icon column without shrinking the hit target.
            <div className="flex w-3.5 shrink-0 items-center justify-center">
              <ConnectedNodeMenu
                groups={connectedNodeGroups}
                open={openNeighborDirection !== null}
                focusDirection={openNeighborDirection}
                title={t('node.connectedNodeNavigation')}
                menuLabel={t('node.connectedNodeNavigation')}
                untitledLabel={t('node.untitled')}
                onOpenChange={(open) =>
                  setOpenNeighborDirection(
                    open
                      ? (openNeighborDirection ??
                          connectedNodeGroups[0].direction)
                      : null,
                  )
                }
                onSelect={selectNeighbor}
              />
            </div>
          )}

          <div
            ref={setLeadingHeaderSlotEl}
            data-preview-header-leading-actions
            className="flex shrink-0 items-center gap-1 empty:hidden"
          />
          {activeItem.type === 'pdf' && expandedNodeId && (
            <PDFNotesButton
              key={expandedNodeId}
              id={expandedNodeId}
              noteNodeId={
                typeof node?.data.noteNodeId === 'string'
                  ? node.data.noteNodeId
                  : undefined
              }
            />
          )}
          {supportsProperties && (
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              className="shrink-0 px-1.5"
              title={t(
                propertiesOpen
                  ? 'node.collapseProperties'
                  : 'node.expandProperties',
              )}
              aria-expanded={propertiesOpen}
              aria-controls={propertiesRegionId}
              onClick={() => {
                if (!expandedNodeId) return;
                revealProperties.current = !propertiesOpen;
                setPropertiesChoice({
                  nodeId: expandedNodeId,
                  open: !propertiesOpen,
                });
              }}
            >
              {propertiesOpen ? <ChevronDown /> : <ChevronRight />}
            </Button>
          )}
          {(!hideDuplicateTitle || isEditingTitle) && (
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <InlineEditableTitle
                editorContainer={
                  hideDuplicateTitle ? (titleEditorHost ?? null) : undefined
                }
                // Align the text, not the control's 4px padding + 1px border.
                className={
                  hideDuplicateTitle
                    ? 'h-6 py-0 text-sm not-italic'
                    : '-ml-1.25'
                }
                width="fill"
                key={expandedNodeId}
                title={liveLabel}
                ariaLabel={t('node.rename')}
                placeholder={t('node.untitled')}
                editor={
                  canEditTitle
                    ? {
                        active: isEditingTitle,
                        draft: draftTitle,
                        onChange: setDraftTitle,
                        onCommit: commitTitle,
                        onKeyboardEditEnd: onRenameKeyboardEnd,
                        onStart: () => {
                          if (
                            !isPrimaryCanvas ||
                            canStartEditing(expandedNodeId)
                          )
                            setIsEditingTitle(true);
                        },
                        onCancel: () => {
                          setDraftTitle(liveLabel);
                          setIsEditingTitle(false);
                        },
                      }
                    : undefined
                }
              />
            </div>
          )}
        </div>

        {/* Right: node-specific actions followed by view-level controls. */}
        <div className="text-fg-muted flex shrink-0 items-center gap-1">
          <div
            ref={setHeaderSlotEl}
            data-preview-header-actions
            className="peer flex items-center gap-1 empty:hidden"
          />
          {!embedded && (
            <div
              aria-hidden="true"
              className="bg-edge-default mx-1 h-5 w-px peer-empty:hidden"
            />
          )}

          {!embedded && (
            <PreviewHeaderButton
              title={t('actions.close')}
              onClick={(e) => {
                e.stopPropagation();
                activeItem.close();
              }}
            >
              <X />
            </PreviewHeaderButton>
          )}
        </div>
      </div>

      {activeItem.type !== 'pdf' ? propertiesPanel : null}

      {/* Content. `relative` anchors the floating in-preview find
          bar (Cmd+F) to the top-right of this body — keeps the
          preview document underneath fully visible instead of
          pushing it down with an inline find row. */}
      {editLockHolder && (
        <div
          role="status"
          data-edit-locked-notice
          className="bg-info-bg text-fg-default border-edge-default shrink-0 border-b px-3 py-1.5 text-xs"
        >
          {t('canvasPresence.editLocked', { label: editLockLabel })}
        </div>
      )}
      <PreviewSearchBody
        searchId={searchableNodeId}
        hasFocusPriority={hasFocusPriority}
        requiresAdapter={requiresSearchAdapter}
        className="relative flex-1 overflow-hidden"
        onBodyElementChange={setPreviewBodyEl}
        // A mouse press in the body is the attempt to edit; touch and pen
        // press there to scroll, and read the notice above instead.
        onPointerDown={
          editLockHolder && canWrite
            ? (event) => {
                if (event.pointerType === 'mouse')
                  showEditLockedHint(editLockHolder);
              }
            : undefined
        }
      >
        <PreviewHeaderSlotContext.Provider value={headerSlotValue}>
          <NodePreviewContent
            key={`${canvasId}:${expandedNodeId}`}
            id={expandedNodeId ?? undefined}
            searchNodeId={previewNodeId}
            scrollViewKey={
              canvasId && expandedNodeId
                ? nodePreviewViewKey(canvasId, expandedNodeId)
                : undefined
            }
            type={activeItem.type}
            data={activeItem.data}
            scrollHeader={
              activeItem.type === 'pdf' ? propertiesPanel : undefined
            }
            readOnly={!canWrite || editLockHolder !== null}
            focusRequestNonce={nodeFocusRequestNonce}
            onFocusRequestHandled={onNodeFocusRequestHandled}
            onDataChange={
              expandedNodeId && canWrite && !editLockHolder
                ? (patch) => {
                    if (!getSpaceSnapshot(canvasId).canWrite) return;
                    updateSpaceNodeData(canvasId, expandedNodeId, patch);
                    onCommit?.();
                  }
                : undefined
            }
          />
        </PreviewHeaderSlotContext.Provider>
      </PreviewSearchBody>
    </div>
  );
};
