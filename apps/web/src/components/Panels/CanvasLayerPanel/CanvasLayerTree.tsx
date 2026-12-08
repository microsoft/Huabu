// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  DndContext,
  MouseSensor,
  TouchSensor,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import {
  SortableContext,
  verticalListSortingStrategy,
  useSortable,
} from '@dnd-kit/sortable';
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';

import { getMissingFileKind } from '@/components/Nodes/missingFile';
import { hasNodePreview } from '@/components/Nodes/previews';
import {
  canRenameSpacePreviewNode,
  getSpacePreviewTargetId,
  openSpaceShortcutTarget,
  renameSpaceShortcutTarget,
} from '@/components/Nodes/spacePreview/spaceShortcutActions';
import { canMoveNodesToParent } from '@/handler/canvasCommand/uiIntent';
import useCanvasStore, { selectCanWriteCanvas } from '@/store/canvasStore.ts';
import { rememberPreviewedAgent } from '@/store/commentDestinationMemory';
import { useExternalImportsStore } from '@/store/externalImportsStore';
import { usePanelStore } from '@/store/panelStore';
import { usePreviewSearchStore } from '@/store/previewSearchStore';
import { openPreviewNode } from '@/store/previewWorkspace/actions';
import { usePreviewWorkspaceStore } from '@/store/previewWorkspace/store';
import { revealNodesOnCanvas } from '@/utils/canvasViewport';
import {
  clearPointerChatDropHover,
  dropNodesOnChatAtPoint,
  extractDndPointerCoordinates,
  updatePointerChatDropHover,
} from '@/utils/io/chatNodeDrop';

import {
  computeCollision as computeCollisionPure,
  resolveDrop as resolveDropPure,
  type DropIntent,
  type ResolvedDrop,
} from './dropResolver';
import { TreeRowItem } from './TreeRowItem';
import { EmptyState } from '../../Common/EmptyState';
import { toast } from '../../Common/Toast';
import {
  BatchNodeActionMenuItems,
  NodeActionMenuItems,
} from '../NodeActionMenuItems';
import {
  filterDeletableSidebarNodeIds,
  resolveOrderedSidebarBatchIds,
  resolveSidebarMultiSelection,
  useSidebarSelectionStore,
  useStudioSidebarEscapeClear,
} from '../sidebarMultiSelection';

import type { DataSourceNodeLike, DataSourceTreeItem } from './types';
import type {
  CollisionDetection,
  DragEndEvent,
  DragMoveEvent,
  DragStartEvent,
} from '@dnd-kit/core';
import type { Node } from '@xyflow/react';

/**
 * See {@link DropIntent} in `./dropResolver` for the full intent model.
 */

/**
 * Resolved caret placement for the current drag-over. Computed from
 * the raw pointer-resolved hover (target row + raw intent) by mapping
 * it to where the dragged node would ACTUALLY land in the visual
 * list — so a caret never appears at a slot the drop would skip over.
 *
 * - `id` → the row the caret is anchored to.
 * - `intent` →
 *     - `'before'`: caret on the row's TOP edge;
 *     - `'after'`: caret on the row's BOTTOM edge;
 *     - `'into'`: NO caret on this row — used when the destination
 *       is a COLLAPSED frame (the children aren't visible so the
 *       caret would have no meaningful slot to land in). The row
 *       still renders the solid `outline-info` frame around its
 *       pill via the same branch as `isIntoFrameHighlight`. For an
 *       EXPANDED frame the drop is encoded as `anchorIntent='after'`
 *       with `depth` bumped one level deeper, so the caret visibly
 *       sits in the new first-child slot.
 * - `depth` → indent (in tree-depth units) used to position the
 *   caret horizontally; reflects the destination parent's children
 *   depth, NOT the anchor row's own depth. Unused when intent is
 *   `'into'` (no caret).
 */
interface DropTarget {
  id: string;
  intent: DropIntent;
  depth: number;
  /**
   * Destination parent id. Collapsed Frames draw a solid outline;
   * expanded Frames use only the indented insertion caret.
   */
  highlightFrameId?: string;
}

interface LayerDragSession {
  ids: Set<string>;
  parentId: string | null;
  blocked: boolean;
}

interface SortableRowProps {
  item: DataSourceTreeItem;
  liveNode?: Node;
  canvasId: string;
  canWrite: boolean;
  isDirectlySelected: boolean;
  isBatchSelected: boolean;
  isHighlighted: boolean;
  tabIndex: 0 | -1;
  isCollapsible: boolean;
  isCollapsed: boolean;
  isLocked: boolean;
  canRename: boolean;
  isDraggingDisabled: boolean;
  isDragging: boolean;
  isDragActive: boolean;
  dropIntent: 'before' | 'after' | 'into' | null;
  dropIntentDepth: number | undefined;
  isIntoFrameHighlight: boolean;
  getIcon: (node: DataSourceNodeLike) => React.ReactNode;
  getDisplayName: (node: DataSourceNodeLike) => string;
  getBatchMenuNodeIds: () => string[];
  onClearBatchSelection: () => void;
  onMenuOpenChange: (id: string, open: boolean) => void;
  onSelect: (id: string, event: React.MouseEvent) => void;
  onFocus: (id: string) => void;
  onKeyDown: (id: string, event: React.KeyboardEvent) => void;
  onRename: (id: string, newName: string) => Promise<boolean>;
  onToggleCollapse: (id: string) => void;
  onToggleLock: (id: string) => void;
}

const SortableRow = React.memo(
  ({
    item,
    liveNode,
    canvasId,
    canWrite,
    isDirectlySelected,
    isBatchSelected,
    isHighlighted,
    tabIndex,
    isCollapsible,
    isCollapsed,
    isLocked,
    canRename,
    isDraggingDisabled,
    isDragging,
    isDragActive,
    dropIntent,
    dropIntentDepth,
    isIntoFrameHighlight,
    getIcon,
    getDisplayName,
    getBatchMenuNodeIds,
    onClearBatchSelection,
    onMenuOpenChange,
    onSelect,
    onFocus,
    onKeyDown,
    onRename,
    onToggleCollapse,
    onToggleLock,
  }: SortableRowProps) => {
    const { t } = useTranslation();
    const { listeners, setNodeRef } = useSortable({
      id: item.id,
    });
    const missingFileKind = getMissingFileKind(item.node.data);
    const missingFileLabel =
      missingFileKind === 'sidecar'
        ? t('layers.nodeContentFileMissing')
        : missingFileKind === 'artifact'
          ? t('layers.nodeSourceFileMissing')
          : undefined;

    // Intentionally drop BOTH the active row's drag transform AND the
    // sibling rows' strategy transform: the dragged row stays in its
    // original slot with its selection styling, and the rest of the
    // list does not "open a gap".
    // The insertion caret is the sole signal for where the drop will
    // land — matching the file-explorer style — so the user never
    // loses the dragged row from view, and the visual gap can't
    // disagree with our anchor resolver (which skips past expanded
    // frame subtrees and may land on a different slot than dnd-kit's
    // raw `over`).
    const style: React.CSSProperties = {};

    return (
      <TreeRowItem
        depth={item.depth}
        icon={getIcon(item.node)}
        label={getDisplayName(item.node)}
        isSelected={isDirectlySelected}
        isHighlighted={isHighlighted}
        isDragging={isDragging}
        isDragActive={isDragActive}
        missingFileLabel={missingFileLabel}
        isCollapsible={isCollapsible}
        isCollapsed={isCollapsed}
        isLocked={isLocked}
        dropIntent={dropIntent}
        dropIntentDepth={dropIntentDepth}
        isIntoFrameHighlight={isIntoFrameHighlight}
        onClick={(e) => onSelect(item.id, e)}
        onFocus={() => onFocus(item.id)}
        onKeyDown={(e) => onKeyDown(item.id, e)}
        role="treeitem"
        aria-level={item.depth + 1}
        aria-selected={isDirectlySelected}
        aria-expanded={isCollapsible ? !isCollapsed : undefined}
        tabIndex={tabIndex}
        data-layer-id={item.id}
        editable={canRename}
        onRename={(newName) => onRename(item.id, newName)}
        onToggleCollapse={() => onToggleCollapse(item.id)}
        onToggleLock={() => onToggleLock(item.id)}
        onMenuOpenChange={(open) => onMenuOpenChange(item.id, open)}
        renderMenuItems={
          isBatchSelected
            ? canWrite && canvasId
              ? ({ closeMenu, anchorElement }) => (
                  <BatchNodeActionMenuItems
                    nodeIds={getBatchMenuNodeIds()}
                    canvasId={canvasId}
                    canWrite={canWrite}
                    anchorElement={anchorElement}
                    onSelectAction={closeMenu}
                    onAfterDelete={onClearBatchSelection}
                  />
                )
              : undefined
            : liveNode && canvasId
              ? ({ closeMenu, anchorElement, startRename }) => (
                  <NodeActionMenuItems
                    node={liveNode}
                    canvasId={canvasId}
                    canWrite={canWrite}
                    surface="sidebar"
                    anchorElement={anchorElement}
                    onRequestRename={canRename ? startRename : undefined}
                    onSelectAction={closeMenu}
                  />
                )
              : undefined
        }
        // DnD plumbing - disabled if dragging is disabled
        forwardedRef={setNodeRef}
        style={style}
        dndListeners={isDraggingDisabled ? undefined : listeners}
      />
    );
  },
);
SortableRow.displayName = 'SortableRow';

export interface CanvasLayerTreeProps {
  navigationState?: {
    focusedId: string | null;
    selectionAnchorId: string | null;
  };
  items: DataSourceTreeItem[];
  getIcon: (node: DataSourceNodeLike) => React.ReactNode;
  getDisplayName: (node: DataSourceNodeLike) => string;
  emptyText?: string;
  /**
   * When `true`, the tree behaves as a flat search-result list:
   * - The collapsed-frame visibility filter is skipped (matches inside
   *   collapsed frames still appear).
   * - All rows are non-collapsible (chevron is hidden) since the result
   *   set is flattened to depth 0 by the parent.
   * - Drag-to-reorder is disabled — reordering a filtered subset would
   *   produce surprising z-order changes that "jump over" hidden nodes.
   */
  isFilterActive?: boolean;
}

const isStructuralNode = (type: string | undefined): boolean =>
  type === 'frame' || type === 'group';

export const resolveCollisionY = (
  pointerCoordinates: { y: number } | null,
  collisionRect: { top: number; height: number },
): number =>
  pointerCoordinates?.y ?? collisionRect.top + collisionRect.height / 2;

export const CanvasLayerTree = ({
  items,
  navigationState,
  getIcon,
  getDisplayName,
  emptyText = 'No items',
  isFilterActive = false,
}: CanvasLayerTreeProps) => {
  const { t } = useTranslation();
  const nodes = useCanvasStore((state) => state.nodes);
  const selectNodes = useCanvasStore((state) => state.selectNodes);
  const reorderNodes = useCanvasStore((state) => state.reorderNodes);
  const tryRename = useCanvasStore((state) => state.tryRename);
  const rfInstance = useCanvasStore((state) => state.rfInstance);
  const canvasWrapper = useCanvasStore((state) => state.canvasWrapper);
  const moveNodeIntoFrame = useCanvasStore((state) => state.moveNodeIntoFrame);
  const moveNodeOutOfFrame = useCanvasStore(
    (state) => state.moveNodeOutOfFrame,
  );
  const toggleFrameCollapse = useCanvasStore(
    (state) => state.toggleFrameCollapse,
  );
  const collapsedFrameIds = useCanvasStore((state) => state.collapsedFrameIds);
  const toggleNodeLock = useCanvasStore((state) => state.toggleNodeLock);
  const canvasId = useCanvasStore((state) => state.canvasId);
  const canWrite = useCanvasStore(selectCanWriteCanvas);
  const previewWorkspace = usePreviewWorkspaceStore((state) => state.workspace);
  const isRightCollapsed = usePanelStore((state) => state.isRightCollapsed);
  const isStudio = usePanelStore((state) => state.isStudio);
  const studioSelectedIds = useSidebarSelectionStore((state) =>
    isStudio && state.canvasId === canvasId ? state.selectedIds : null,
  );
  useStudioSidebarEscapeClear(isStudio && studioSelectedIds !== null);

  const isFrameCollapsed = (frameId: string) => collapsedFrameIds.has(frameId);

  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 5 } }),
    useSensor(TouchSensor, {
      activationConstraint: { delay: 250, tolerance: 5 },
    }),
  );

  // ============================================================
  // Drag state — local to the panel. `dropTarget` is recomputed on
  // every `onDragMove` tick from the pointer's position within the
  // hovered row, then mapped onto the row that should host the
  // indicator (see `resolveAnchor` in `handleDragMove` for the
  // "skip past an expanded frame's subtree" logic). It drives both
  // the indicator visuals on `TreeRowItem` and the action dispatched
  // in `onDragEnd`.
  //
  // We use `onDragMove` (not just `onDragOver`) because @dnd-kit only
  // fires `onDragOver` when `over.id` changes — so moving the pointer
  // WITHIN the same row from one ratio-zone to another (e.g. from a
  // frame row's `before` strip into its `into` middle) would otherwise
  // keep a stale `dropTarget` / cached resolve and dispatch the wrong
  // intent on release. `onDragMove` fires on every pointer tick so the
  // cache is always in sync with the current zone.
  // ============================================================
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);
  const dragSessionRef = useRef<LayerDragSession | null>(null);
  const [draggingIds, setDraggingIds] = useState<ReadonlySet<string>>(
    new Set(),
  );

  // Snapshot of the most recent `resolveDrop` result from
  // `onDragMove`, keyed by `activeId`. `onDragEnd` reuses this
  // instead of re-running `resolveDrop` on the release event's
  // pointer position — so the slot the user SAW under the caret is
  // exactly the slot the drop dispatches against, even if the
  // release event's collision result differs by a pixel (e.g. the
  // pointer drifted between the last `onDragMove` frame and the
  // `pointerup` event, or @dnd-kit re-measures rects on release).
  // Cleared on cancel and on every new drag (when `activeId`
  // changes).
  const lastResolvedRef = useRef<{
    activeId: string;
    resolved: ResolvedDrop;
  } | null>(null);

  // Anchor row for Shift+click range selection. Updated on every plain
  // or Cmd/Ctrl+click; preserved across Shift+clicks so the user can
  // extend / re-extend the range from the same starting row (matches
  // Finder / VS Code behaviour). `null` until the user has clicked any
  // row in this tree session.
  const selectionAnchorRef = useRef<string | null>(
    navigationState?.selectionAnchorId ?? null,
  );
  const treeRef = useRef<HTMLDivElement>(null);
  const [focusedId, setFocusedId] = useState<string | null>(
    () => navigationState?.focusedId ?? items[0]?.id ?? null,
  );
  useEffect(() => {
    if (!navigationState) return;
    navigationState.focusedId = focusedId;
    return () => {
      navigationState.selectionAnchorId = selectionAnchorRef.current;
    };
  }, [focusedId, navigationState]);

  // Filter out children of collapsed frames.
  // In filter mode the parent already produced a flat result set; we
  // bypass the collapsed-frame walk entirely so a match buried inside a
  // currently-collapsed frame still surfaces in search results.
  const visibleItems = useMemo(() => {
    if (isFilterActive) return items;

    const result: DataSourceTreeItem[] = [];
    const itemMap = new Map(items.map((item) => [item.id, item]));

    for (const item of items) {
      // If this item is a child of a collapsed frame, skip it
      let parentId = item.node.parentId;
      let shouldHide = false;
      while (parentId) {
        if (collapsedFrameIds.has(parentId)) {
          shouldHide = true;
          break;
        }
        const parent = itemMap.get(parentId);
        parentId = parent?.node.parentId;
      }

      if (!shouldHide) {
        result.push(item);
      }
    }

    return result;
  }, [items, collapsedFrameIds, isFilterActive]);

  const previewVisibleIdSet = useMemo(() => {
    const visible = new Set<string>();
    if (!isStudio && isRightCollapsed) return visible;
    for (const group of previewWorkspace.groups) {
      const tab = group.activeTabId
        ? previewWorkspace.tabs[group.activeTabId]
        : undefined;
      if (
        tab?.target.kind === 'node' &&
        (!canvasId || !tab.target.canvasId || tab.target.canvasId === canvasId)
      ) {
        visible.add(tab.target.nodeId);
      }
    }
    return visible;
  }, [canvasId, isRightCollapsed, isStudio, previewWorkspace]);

  const hierarchyNodeById = useMemo(
    () => new Map(nodes.map((node) => [node.id, node])),
    [nodes],
  );

  useEffect(() => {
    if (!isStudio || !canvasId) return;
    useSidebarSelectionStore
      .getState()
      .pruneToNodeIds(canvasId, new Set(hierarchyNodeById.keys()));
  }, [canvasId, hierarchyNodeById, isStudio]);

  const selectedIdSet = useMemo(() => {
    if (isStudio) {
      if (studioSelectedIds !== null) {
        const set = new Set<string>();
        for (const id of studioSelectedIds) {
          if (hierarchyNodeById.has(id)) set.add(id);
        }
        return set;
      }
      return previewVisibleIdSet;
    }
    const set = new Set<string>();
    for (const n of nodes) if (n.selected) set.add(n.id);
    return set;
  }, [
    hierarchyNodeById,
    isStudio,
    nodes,
    previewVisibleIdSet,
    studioSelectedIds,
  ]);

  const hasExplicitBatchSelection = isStudio
    ? studioSelectedIds !== null && selectedIdSet.size > 1
    : selectedIdSet.size > 1;

  const orderedVisibleIds = useMemo(
    () => visibleItems.map((item) => item.id),
    [visibleItems],
  );

  const highlightedIdSet = useMemo(() => {
    const highlighted = new Set<string>(selectedIdSet);
    // Pre-index visibleItems for O(1) lookup; the previous implementation
    // called `visibleItems.find` / `indexOf` inside the per-selection loop
    // which made highlight recomputation O(N * M).
    const indexById = new Map<string, number>();
    for (let i = 0; i < visibleItems.length; i += 1) {
      indexById.set(visibleItems[i].id, i);
    }

    selectedIdSet.forEach((id) => {
      const idx = indexById.get(id);
      if (idx === undefined) return;
      const selectedItem = visibleItems[idx];
      if (
        selectedItem.node.type !== 'frame' &&
        selectedItem.node.type !== 'group'
      ) {
        return;
      }
      for (let i = idx + 1; i < visibleItems.length; i += 1) {
        if (visibleItems[i].depth > selectedItem.depth) {
          highlighted.add(visibleItems[i].id);
        } else {
          break;
        }
      }
    });
    return highlighted;
  }, [selectedIdSet, visibleItems]);

  // Pre-index items + descendant sets so the per-tick collision /
  // intent computation stays O(1). `descendantsOf` is used to forbid
  // dropping a frame INTO one of its own descendants (would create a
  // cycle in the parent chain).
  const itemById = useMemo(
    () => new Map(items.map((item) => [item.id, item])),
    [items],
  );
  const visibleItemMap = useMemo(
    () => new Map(visibleItems.map((item) => [item.id, item])),
    [visibleItems],
  );
  const childrenByParent = useMemo(() => {
    const children = new Map<string, string[]>();
    for (const node of nodes) {
      const parentId = node.parentId;
      if (!parentId) continue;
      const ids = children.get(parentId) ?? [];
      ids.push(node.id);
      children.set(parentId, ids);
    }
    return children;
  }, [nodes]);

  useEffect(() => {
    if (visibleItems.length === 0) {
      setFocusedId(null);
      return;
    }
    if (focusedId && visibleItemMap.has(focusedId)) return;

    let nextId = focusedId;
    while (nextId && !visibleItemMap.has(nextId)) {
      nextId = itemById.get(nextId)?.node.parentId ?? null;
    }
    setFocusedId(
      nextId ??
        visibleItems.find((item) => selectedIdSet.has(item.id))?.id ??
        visibleItems[0].id,
    );
  }, [focusedId, itemById, selectedIdSet, visibleItemMap, visibleItems]);

  // One-shot "show this node here" request, e.g. from a node link in Chat.
  // Expanding a collapsed ancestor re-runs this effect with the row visible.
  const locateRequest = usePanelStore((state) => state.layerLocateRequest);
  useEffect(() => {
    if (!locateRequest) return;
    const { nodeId, nonce } = locateRequest;
    const consume = () =>
      usePanelStore.getState().consumeLayerLocateRequest(nonce);
    // The panel decides what to do when the node has no row in this list.
    if (!itemById.has(nodeId)) return;
    if (!visibleItemMap.has(nodeId)) {
      const collapsed = new Set(useCanvasStore.getState().collapsedFrameIds);
      let parentId = itemById.get(nodeId)?.node.parentId;
      let expanded = false;
      while (parentId) {
        expanded = collapsed.delete(parentId) || expanded;
        parentId = itemById.get(parentId)?.node.parentId;
      }
      if (expanded) useCanvasStore.setState({ collapsedFrameIds: collapsed });
      else consume();
      return;
    }
    setFocusedId(nodeId);
    // Consume only after scrolling: consuming changes this effect's
    // dependency, and its cleanup would cancel a frame still waiting.
    const frame = requestAnimationFrame(() => {
      for (const row of treeRef.current?.querySelectorAll<HTMLElement>(
        '[data-layer-id]',
      ) ?? []) {
        if (row.dataset.layerId === nodeId) {
          row.scrollIntoView({ block: 'nearest' });
          break;
        }
      }
      consume();
    });
    return () => cancelAnimationFrame(frame);
  }, [itemById, locateRequest, visibleItemMap]);

  const focusRow = useCallback((id: string) => {
    setFocusedId(id);
    requestAnimationFrame(() => {
      const rows =
        treeRef.current?.querySelectorAll<HTMLElement>('[data-layer-id]');
      for (const row of rows ?? []) {
        if (row.dataset.layerId === id) {
          row.focus();
          break;
        }
      }
    });
  }, []);

  const setFrameCollapsed = useCallback((id: string, collapsed: boolean) => {
    const current = useCanvasStore.getState().collapsedFrameIds;
    if (current.has(id) === collapsed) return;
    const next = new Set(current);
    if (collapsed) next.add(id);
    else next.delete(id);
    useCanvasStore.setState({ collapsedFrameIds: next });
  }, []);

  const expandItemAndAncestors = useCallback(
    (item: DataSourceTreeItem, includeItem: boolean) => {
      const ids: string[] = [];
      if (includeItem) ids.push(item.id);
      let parentId = item.node.parentId;
      while (parentId) {
        ids.push(parentId);
        parentId = hierarchyNodeById.get(parentId)?.parentId;
      }
      if (ids.length === 0) return;

      const current = useCanvasStore.getState().collapsedFrameIds;
      if (!ids.some((id) => current.has(id))) return;
      const next = new Set(current);
      for (const id of ids) next.delete(id);
      useCanvasStore.setState({ collapsedFrameIds: next });
    },
    [hierarchyNodeById],
  );
  const descendantsByFrameId = useMemo(() => {
    const childrenByParent = new Map<string, string[]>();
    for (const item of items) {
      const pid = item.node.parentId;
      if (!pid) continue;
      const arr = childrenByParent.get(pid) ?? [];
      arr.push(item.id);
      childrenByParent.set(pid, arr);
    }
    const out = new Map<string, Set<string>>();
    const collect = (rootId: string): Set<string> => {
      const cached = out.get(rootId);
      if (cached) return cached;
      const set = new Set<string>();
      const stack = [rootId];
      while (stack.length > 0) {
        const id = stack.pop() as string;
        const kids = childrenByParent.get(id);
        if (!kids) continue;
        for (const kid of kids) {
          if (!set.has(kid)) {
            set.add(kid);
            stack.push(kid);
          }
        }
      }
      out.set(rootId, set);
      return set;
    };
    for (const item of items) {
      if (item.node.type === 'frame' || item.node.type === 'group') {
        collect(item.id);
      }
    }
    return out;
  }, [items]);

  /**
   * dnd-kit adapter around the pure {@link computeCollisionPure} —
   * extracts `pointerY` + per-candidate rect data from the dnd-kit
   * event shape, runs the zone rules (see `./dropResolver`), and
   * wraps the result back into dnd-kit's `Collision[]` format with
   * the `DropIntent` encoded in `data.intent`.
   */
  const collisionDetection: CollisionDetection = useCallback(
    ({
      pointerCoordinates,
      collisionRect,
      droppableContainers,
      droppableRects,
      active,
    }) => {
      const candidates = [];
      const session = dragSessionRef.current;
      if (session?.blocked) return [];
      const excludedIds = new Set(session?.ids);
      if (session && session.ids.size > 1) {
        for (const id of session.ids) {
          for (const descendant of descendantsByFrameId.get(id) ?? []) {
            excludedIds.add(descendant);
          }
        }
      }
      for (const c of droppableContainers) {
        const id = String(c.id);
        if (excludedIds.has(id)) continue;
        const rect = droppableRects.get(c.id);
        if (!rect) continue;
        candidates.push({
          id: c.id as string,
          top: rect.top,
          height: rect.height,
        });
      }
      const out = computeCollisionPure({
        pointerY: resolveCollisionY(pointerCoordinates, collisionRect),
        activeId: active.id as string,
        candidates,
        visibleItems,
        itemById,
        descendantsByFrameId,
        collapsedFrameIds,
      });
      if (!out) return [];
      return [{ id: out.id, data: { intent: out.intent } }];
    },
    [collapsedFrameIds, descendantsByFrameId, itemById, visibleItems],
  );

  /**
   * Unified resolver for both the drag-over indicator AND the
   * drop dispatch. Maps the raw collision result `(overId, rawIntent)`
   * onto:
   *   - the row+intent the INDICATOR should be drawn on (`anchorId`,
   *     `anchorIntent`, `anchorDepth`);
   *   - the row+intent the DROP action should be dispatched against
   *     (`effectiveOverId`, `effectiveIntent`).
   *
   * `handleDragOver` reads the anchor fields; `handleDragEnd` reads
   * the effective fields. Sharing this resolver guarantees that the
   * caret / highlight the user sees is exactly the slot the drop
   * will land in — no more "caret outside the frame but drop lands
   * inside" mismatches.
   *
   * Rules (in order):
   *
   *   1. `'into'` over a frame / group → drop as first child of the
   *      frame. Indicator: COLLAPSED frame → solid outline on the frame
   *      row's pill (caret would have nowhere meaningful to sit since
   *      the children aren't visible). EXPANDED frame → caret on the
   *      bottom edge of the frame row, indented to child depth (it
   *      visually sits in the slot the new first child will occupy).
   *      Expanded frames have no `after` zone in `collisionDetection`
   *      (its semantic collides with the next visible child row's
   *      `before` edge), so we don't need a separate rule for it.
   *
   *   2. `'after'` over a NON-container row that is the panel-bottom
   *      direct child of its parent frame → drop as sibling-below
   *      the parent frame (escape one nesting level). Indicator:
   *      caret on this row's BOTTOM edge but indented to the parent
   *      frame's depth, so the caret reads as "outside parent frame
   *      at sibling level". If the parent frame itself sits inside
   *      a grandparent frame, the grandparent gets the destination
   *      highlight.
   *
   *   3. Default → pass through: indicator on `overId` at its own
   *      depth, drop dispatched against `overId` with `rawIntent`.
   *      If `overId` sits inside a frame, the caret's indentation
   *      identifies that parent without outlining its expanded row.
   */
  /**
   * Adapter around the pure {@link resolveDropPure}. Closes over
   * the panel's current `itemById` / `visibleItemMap` /
   * `visibleItems` / `collapsedFrameIds` so call sites can pass
   * just `(overId, rawIntent)`.
   *
   * See `./dropResolver` for the rules.
   */
  const resolveDrop = useCallback(
    (
      activeId: string,
      overId: string,
      rawIntent: DropIntent,
      session = dragSessionRef.current,
    ): ResolvedDrop | null => {
      if (session?.blocked) return null;
      let resolved: ResolvedDrop;
      if (session && session.ids.size > 1) {
        const target = itemById.get(overId);
        if (
          !target ||
          session.ids.has(overId) ||
          [...session.ids].some((id) =>
            descendantsByFrameId.get(id)?.has(overId),
          )
        )
          return null;
        if (rawIntent !== 'into') {
          // Group insertion stays inside the hovered sibling's parent,
          // including its final child; it does not escape a nesting level.
          resolved = {
            anchorId: overId,
            anchorIntent: rawIntent,
            anchorDepth: target.depth,
            effectiveOverId: overId,
            effectiveIntent: rawIntent,
            intoHighlightId: target.node.parentId,
          };
        } else {
          resolved = resolveDropPure({
            overId,
            rawIntent,
            itemById,
            visibleItemMap,
            visibleItems,
            collapsedFrameIds,
          });
        }
      } else {
        resolved = resolveDropPure({
          overId,
          rawIntent,
          itemById,
          visibleItemMap,
          visibleItems,
          collapsedFrameIds,
        });
      }
      const liveNodes = useCanvasStore.getState().nodes;
      const target = liveNodes.find(
        (node) => node.id === resolved.effectiveOverId,
      );
      const destination =
        resolved.effectiveIntent === 'into'
          ? resolved.effectiveOverId
          : target?.parentId;
      if (
        !target ||
        !canMoveNodesToParent(
          liveNodes,
          [...(session?.ids ?? [activeId])],
          destination ?? null,
        )
      )
        return null;
      return resolved;
    },
    [
      collapsedFrameIds,
      descendantsByFrameId,
      itemById,
      visibleItemMap,
      visibleItems,
    ],
  );

  const handleDragStart = useCallback(
    (event: DragStartEvent) => {
      setDraggingIds(new Set());
      lastResolvedRef.current = null;
      setDropTarget(null);
      const liveNodes = useCanvasStore.getState().nodes;
      const activeId = String(event.active.id);
      const active = liveNodes.find((node) => node.id === activeId);
      if (!active) {
        dragSessionRef.current = {
          ids: new Set(),
          parentId: null,
          blocked: true,
        };
        toast(t('layers.nodeUnavailable'), { tone: 'warning' });
        return;
      }
      const inStudio = usePanelStore.getState().isStudio;
      const studioState = useSidebarSelectionStore.getState();
      const studioExplicitIds =
        inStudio &&
        studioState.canvasId === canvasId &&
        studioState.selectedIds !== null
          ? new Set(studioState.selectedIds)
          : null;
      const moving = inStudio
        ? studioExplicitIds?.has(activeId)
          ? liveNodes.filter((node) => studioExplicitIds.has(node.id))
          : [active]
        : active.selected
          ? liveNodes.filter((node) => node.selected)
          : [active];
      const parentId = active.parentId ?? null;
      const blocked = moving.some(
        (node) => (node.parentId ?? null) !== parentId,
      );
      const ids = new Set(moving.map((node) => node.id));
      dragSessionRef.current = { ids, parentId, blocked };
      if (blocked) {
        toast(t('layers.multiDragSameParentOnly'), { tone: 'info' });
        return;
      }
      if (!inStudio && !active.selected) selectNodes([activeId], false);
      setDraggingIds(ids);
    },
    [canvasId, selectNodes, t],
  );

  const handleDragMove = useCallback(
    (event: DragMoveEvent) => {
      const hoveringChat = updatePointerChatDropHover(
        extractDndPointerCoordinates(event),
        canvasId,
      );
      if (hoveringChat) {
        setDropTarget(null);
        lastResolvedRef.current = null;
        return;
      }
      const activeId = event.active.id as string;
      const overId = event.over?.id as string | undefined;
      const rawIntent = (
        event.collisions?.[0]?.data as { intent?: DropIntent } | undefined
      )?.intent;
      if (!overId || !rawIntent) {
        setDropTarget(null);
        lastResolvedRef.current = null;
        return;
      }

      const resolved = resolveDrop(activeId, overId, rawIntent);
      if (!resolved) {
        setDropTarget(null);
        lastResolvedRef.current = null;
        return;
      }
      lastResolvedRef.current = { activeId, resolved };
      setDropTarget((prev) =>
        prev &&
        prev.id === resolved.anchorId &&
        prev.intent === resolved.anchorIntent &&
        prev.depth === resolved.anchorDepth &&
        prev.highlightFrameId === resolved.intoHighlightId
          ? prev
          : {
              id: resolved.anchorId,
              intent: resolved.anchorIntent,
              depth: resolved.anchorDepth,
              highlightFrameId: resolved.intoHighlightId,
            },
      );
    },
    [canvasId, resolveDrop],
  );

  const handleDragCancel = useCallback(() => {
    clearPointerChatDropHover();
    dragSessionRef.current = null;
    setDraggingIds(new Set());
    setDropTarget(null);
    lastResolvedRef.current = null;
  }, []);

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      const session = dragSessionRef.current;
      dragSessionRef.current = null;
      setDraggingIds(new Set());
      setDropTarget(null);

      const { active, over } = event;
      const activeId = active.id as string;
      const chatDropSet = session?.ids ?? new Set([activeId]);
      const orderedChatDropIds = resolveOrderedSidebarBatchIds(
        orderedVisibleIds,
        chatDropSet,
      );
      if (
        dropNodesOnChatAtPoint(
          extractDndPointerCoordinates(event),
          canvasId,
          orderedChatDropIds,
        )
      ) {
        lastResolvedRef.current = null;
        return;
      }
      if (!over || session?.blocked) {
        lastResolvedRef.current = null;
        return;
      }

      const rawOverId = over.id as string;
      if (activeId === rawOverId) {
        lastResolvedRef.current = null;
        return;
      }

      const rawIntent = (
        event.collisions?.[0]?.data as { intent?: DropIntent } | undefined
      )?.intent;
      if (!rawIntent) {
        lastResolvedRef.current = null;
        return;
      }

      // Prefer the snapshot from the last `onDragOver` tick: the
      // slot the user SAW under the caret at the moment they decided
      // to release. Re-running `resolveDrop` here on the release
      // event's (potentially slightly different) pointer can flip
      // the rule — e.g. a sub-pixel drift across the frame top/middle
      // boundary would silently turn "above the frame" into "first
      // child of the frame". Fall back to a fresh resolve only if the
      // snapshot is missing or stale (different `activeId`).
      const cached = lastResolvedRef.current;
      const resolved =
        cached && cached.activeId === activeId
          ? cached.resolved
          : resolveDrop(activeId, rawOverId, rawIntent, session);
      lastResolvedRef.current = null;
      if (!resolved) {
        toast(t('layers.invalidFrameDrop'), { tone: 'warning' });
        return;
      }
      const { effectiveOverId, effectiveIntent } = resolved;
      if (activeId === effectiveOverId) return;

      const liveNodes = useCanvasStore.getState().nodes;
      const activeItem = liveNodes.find((node) => node.id === activeId);
      const targetItem = liveNodes.find((node) => node.id === effectiveOverId);
      if (!activeItem || !targetItem) {
        toast(t('layers.nodeUnavailable'), { tone: 'warning' });
        return;
      }

      const activeParentId = activeItem.parentId ?? null;
      const sourceIds = session?.ids ?? new Set([activeId]);
      const moving = liveNodes.filter((node) => sourceIds.has(node.id));
      const movingIds = moving.map((node) => node.id);
      const dragOperand = sourceIds.size > 1 ? movingIds : activeId;

      if (session && session.ids.size > 1) {
        if (
          moving.length !== session.ids.size ||
          session.ids.has(targetItem.id)
        ) {
          toast(t('layers.nodeUnavailable'), { tone: 'warning' });
          return;
        }
        if (
          moving.some((node) => (node.parentId ?? null) !== session.parentId)
        ) {
          toast(t('layers.multiDragSameParentOnly'), { tone: 'info' });
          return;
        }
      }

      // `into` → make `activeId` a child of the target frame, placed
      // as the topmost visible (top-of-panel) child. The tree is built
      // by DFS in reverse-children order so the FIRST item in `items`
      // whose parent matches the target is its highest-z (last-in-
      // array) child. Inserting AFTER that child in the nodes array
      // makes the new node the very last entry → the new top of the
      // visual list. If the frame is empty we pass no reorderTarget
      // and let the store decide the default placement.
      if (effectiveIntent === 'into') {
        const topmostChild = liveNodes
          .filter(
            (node) =>
              node.parentId === effectiveOverId && !sourceIds.has(node.id),
          )
          .at(-1);
        moveNodeIntoFrame(
          dragOperand,
          effectiveOverId,
          topmostChild
            ? { nodeId: topmostChild.id, position: 'after' }
            : undefined,
        );
        return;
      }

      // `before` / `after` → place `activeId` adjacent to the target
      // row. If the target's parent differs from the active's parent
      // this is also a hierarchy change (move-into / move-out).
      //
      // Visual ↔ array axis flip: the panel renders nodes in REVERSE
      // array order (top of panel = higher z = later in `nodes`), so a
      // pointer in the TOP zone of the target (visual `before`) means
      // the user wants the dragged node ABOVE the target visually =
      // HIGHER z = AFTER the target in the nodes array, and vice versa.
      const position: 'before' | 'after' =
        effectiveIntent === 'before' ? 'after' : 'before';
      const targetParentId = targetItem.parentId ?? null;

      if (targetParentId === activeParentId) {
        reorderNodes(dragOperand, effectiveOverId, position);
        return;
      }

      if (targetParentId === null) {
        // Move out of the current frame and land next to the target
        // top-level row.
        moveNodeOutOfFrame(dragOperand, {
          nodeId: effectiveOverId,
          position,
        });
        return;
      }

      // Move into the target's frame at this slot.
      moveNodeIntoFrame(dragOperand, targetParentId, {
        nodeId: effectiveOverId,
        position,
      });
    },
    [
      canvasId,
      moveNodeIntoFrame,
      moveNodeOutOfFrame,
      orderedVisibleIds,
      reorderNodes,
      resolveDrop,
      t,
    ],
  );

  // Stable handlers — these read fresh state from the store inside the
  // callback (rather than closing over `selectedIdSet`, which changes
  // every selection) so they retain identity across renders. That keeps
  // `SortableRow`'s `React.memo` valid for unchanged rows.
  const activatePrimary = useCallback(
    (id: string) => {
      const item = itemById.get(id);
      const snapshot = useCanvasStore.getState();
      const node = snapshot.nodes.find((candidate) => candidate.id === id);
      if (!item || !node) {
        toast(t('layers.nodeUnavailable'), { tone: 'warning' });
        return;
      }

      const inStudio = usePanelStore.getState().isStudio;
      const structural = isStructuralNode(node.type);
      if (structural) {
        expandItemAndAncestors(item, false);
        if (snapshot.collapsedFrameIds.has(id)) {
          setFrameCollapsed(id, false);
        } else if (inStudio || node.selected) {
          setFrameCollapsed(id, true);
        }
      } else {
        expandItemAndAncestors(item, false);
      }
      if (!inStudio) {
        snapshot.selectNodes([id], false);
      } else {
        useSidebarSelectionStore
          .getState()
          .setSelection(snapshot.canvasId, null, id);
      }
      selectionAnchorRef.current = id;

      if (inStudio && node.type === 'spacePreview') {
        const targetCanvasId = getSpacePreviewTargetId(node);
        if (
          !targetCanvasId ||
          !openSpaceShortcutTarget({
            targetCanvasId,
            entryNodeId: node.id,
            sourceCanvasId: snapshot.canvasId,
          })
        ) {
          toast(t('layers.nodeUnavailable'), { tone: 'warning' });
        }
        return;
      }

      if (structural) {
        if ((childrenByParent.get(id)?.length ?? 0) === 0) {
          toast(t('layers.emptyFrame'), { tone: 'info' });
        }
      } else if (!previewVisibleIdSet.has(id)) {
        if (node.type === 'question') {
          const threadId = node.data.threadId;
          if (typeof threadId === 'string' && threadId) {
            const tabId = openPreviewNode(id, {
              transient: true,
              userInitiated: true,
            });
            if (tabId) {
              usePreviewWorkspaceStore
                .getState()
                .requestChatOpen(tabId, 'bottom');
            }
          } else {
            toast(t('layers.nodeFocusedNoPreview'), { tone: 'info' });
          }
        } else if (hasNodePreview(node.type ?? '')) {
          openPreviewNode(id, { transient: true });
        } else {
          toast(t('layers.nodeFocusedNoPreview'), { tone: 'info' });
        }
      }

      if (!structural && previewVisibleIdSet.has(id)) {
        const previewState = usePreviewWorkspaceStore.getState();
        const visibleGroup = previewState.workspace.groups.find((group) => {
          const activeTab = group.activeTabId
            ? previewState.workspace.tabs[group.activeTabId]
            : undefined;
          return (
            activeTab?.target.kind === 'node' &&
            activeTab.target.canvasId === snapshot.canvasId &&
            activeTab.target.nodeId === id
          );
        });
        if (visibleGroup?.activeTabId) {
          previewState.activateTab(visibleGroup.activeTabId);
        }
        rememberPreviewedAgent({
          kind: 'node',
          canvasId: snapshot.canvasId,
          nodeId: id,
        });
        if (hasNodePreview(node.type ?? '')) {
          usePreviewSearchStore.getState().setPreferredSurface('preview');
        }
      }

      if (snapshot.rfInstance && snapshot.canvasWrapper) {
        revealNodesOnCanvas(
          snapshot.rfInstance,
          snapshot.canvasWrapper,
          [id],
          400,
        );
      }
    },
    [
      childrenByParent,
      expandItemAndAncestors,
      itemById,
      previewVisibleIdSet,
      setFrameCollapsed,
      t,
    ],
  );

  const handleSelect = useCallback(
    (id: string, event: React.MouseEvent) => {
      event.stopPropagation();
      const isShift = event.shiftKey;
      const isMulti = event.metaKey || event.ctrlKey;
      if (!isShift && !isMulti) {
        activatePrimary(id);
        return;
      }

      // Snapshot the selection BEFORE dispatching so toggle / range math
      // operates on the pre-update set.
      const snapshot = useCanvasStore.getState();
      if (usePanelStore.getState().isStudio) {
        const studioState = useSidebarSelectionStore.getState();
        const hasExplicitSession =
          studioState.canvasId === snapshot.canvasId &&
          studioState.selectedIds !== null;
        const seedIds = Array.from(previewVisibleIdSet).filter((pid) =>
          hierarchyNodeById.has(pid),
        );
        const currentSelectedIds = hasExplicitSession
          ? (studioState.selectedIds ?? [])
          : seedIds;
        const currentAnchor =
          (studioState.canvasId === snapshot.canvasId
            ? studioState.anchorId
            : null) ??
          selectionAnchorRef.current ??
          (seedIds.length > 0 ? seedIds[0] : null);
        const next = resolveSidebarMultiSelection({
          orderedVisibleIds,
          currentSelectedIds,
          anchorId: currentAnchor,
          clickedId: id,
          shiftKey: isShift,
          modKey: isMulti,
        });
        studioState.setSelection(
          snapshot.canvasId,
          next.selectedIds,
          next.anchorId,
        );
        selectionAnchorRef.current = next.anchorId;
        return;
      }

      const currentSelected: string[] = [];
      for (const n of snapshot.nodes) {
        if (n.selected) currentSelected.push(n.id);
      }
      const currentAnchor =
        selectionAnchorRef.current ??
        (currentSelected.length === 1 ? currentSelected[0] : null);
      const next = resolveSidebarMultiSelection({
        orderedVisibleIds,
        currentSelectedIds: currentSelected,
        anchorId: currentAnchor,
        clickedId: id,
        shiftKey: isShift,
        modKey: isMulti,
      });

      selectNodes(next.selectedIds, false);
      selectionAnchorRef.current = next.anchorId;

      if (rfInstance && canvasWrapper && next.selectedIds.length > 0) {
        revealNodesOnCanvas(rfInstance, canvasWrapper, next.selectedIds, 400);
      }
    },
    [
      activatePrimary,
      canvasWrapper,
      hierarchyNodeById,
      orderedVisibleIds,
      previewVisibleIdSet,
      rfInstance,
      selectNodes,
    ],
  );

  const getBatchMenuNodeIds = useCallback(() => {
    const snapshot = useCanvasStore.getState();
    const liveIds = new Set(snapshot.nodes.map((node) => node.id));
    if (usePanelStore.getState().isStudio) {
      const studioState = useSidebarSelectionStore.getState();
      const explicitIds =
        studioState.canvasId === snapshot.canvasId &&
        studioState.selectedIds !== null
          ? studioState.selectedIds.filter((id) => liveIds.has(id))
          : [];
      return resolveOrderedSidebarBatchIds(
        orderedVisibleIds,
        new Set(explicitIds),
      );
    }
    const selectedSet = new Set(
      snapshot.nodes.filter((node) => node.selected).map((node) => node.id),
    );
    return resolveOrderedSidebarBatchIds(orderedVisibleIds, selectedSet);
  }, [orderedVisibleIds]);

  const handleClearBatchSelection = useCallback(() => {
    if (usePanelStore.getState().isStudio) {
      useSidebarSelectionStore.getState().clearSelection();
    }
  }, []);

  const handleRowMenuOpenChange = useCallback((id: string, open: boolean) => {
    if (!open) return;
    const snapshot = useCanvasStore.getState();
    if (usePanelStore.getState().isStudio) {
      const studioState = useSidebarSelectionStore.getState();
      if (
        studioState.canvasId === snapshot.canvasId &&
        studioState.selectedIds !== null &&
        !studioState.selectedIds.includes(id)
      ) {
        studioState.setSelection(snapshot.canvasId, [id], id);
        selectionAnchorRef.current = id;
      }
      return;
    }
    const currentSelected = snapshot.nodes
      .filter((node) => node.selected)
      .map((node) => node.id);
    if (currentSelected.length > 0 && !currentSelected.includes(id)) {
      snapshot.selectNodes([id], false);
      selectionAnchorRef.current = id;
    }
  }, []);

  const handleRowKeyDown = useCallback(
    (id: string, event: React.KeyboardEvent) => {
      if (event.target !== event.currentTarget) return;
      const index = visibleItems.findIndex((item) => item.id === id);
      if (index < 0) return;
      const item = visibleItems[index];
      const structural = isStructuralNode(item.node.type);

      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        activatePrimary(id);
        return;
      }
      if (
        event.key === 'Escape' &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey
      ) {
        if (usePanelStore.getState().isStudio) {
          const studioState = useSidebarSelectionStore.getState();
          if (studioState.selectedIds !== null) {
            event.preventDefault();
            studioState.clearSelection();
          }
        } else {
          const snapshot = useCanvasStore.getState();
          if (snapshot.nodes.some((node) => node.selected)) {
            event.preventDefault();
            snapshot.selectNodes([], false);
          }
        }
        return;
      }
      if (
        (event.key === 'Delete' || event.key === 'Backspace') &&
        !event.nativeEvent.isComposing &&
        !event.altKey &&
        !event.ctrlKey
      ) {
        const snapshot = useCanvasStore.getState();
        if (!selectCanWriteCanvas(snapshot)) {
          return;
        }
        if (usePanelStore.getState().isStudio) {
          const studioState = useSidebarSelectionStore.getState();
          if (
            studioState.canvasId === snapshot.canvasId &&
            studioState.selectedIds !== null &&
            studioState.selectedIds.length > 0
          ) {
            event.preventDefault();
            const deletable = filterDeletableSidebarNodeIds(
              snapshot.nodes,
              studioState.selectedIds,
            );
            if (deletable.length > 0) {
              snapshot.deleteNodes(deletable);
              studioState.clearSelection();
            }
          }
          return;
        }
        const selected = snapshot.nodes
          .filter((node) => node.selected)
          .map((node) => node.id);
        if (selected.length > 0) {
          event.preventDefault();
          const deletable = filterDeletableSidebarNodeIds(
            snapshot.nodes,
            selected,
          );
          if (deletable.length > 0) {
            snapshot.deleteNodes(deletable);
          }
        }
        return;
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        if (index < visibleItems.length - 1) {
          focusRow(visibleItems[index + 1].id);
        }
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        if (index > 0) focusRow(visibleItems[index - 1].id);
        return;
      }
      if (event.key === 'Home') {
        event.preventDefault();
        focusRow(visibleItems[0].id);
        return;
      }
      if (event.key === 'End') {
        event.preventDefault();
        focusRow(visibleItems[visibleItems.length - 1].id);
        return;
      }
      if (event.key === 'ArrowRight') {
        event.preventDefault();
        if (!structural) return;
        if (collapsedFrameIds.has(id)) {
          setFrameCollapsed(id, false);
          return;
        }
        const firstChild = visibleItems.find(
          (candidate) => candidate.node.parentId === id,
        );
        if (firstChild) focusRow(firstChild.id);
        return;
      }
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        if (structural && !collapsedFrameIds.has(id)) {
          setFrameCollapsed(id, true);
          return;
        }
        const parentId = item.node.parentId;
        if (parentId && visibleItemMap.has(parentId)) {
          focusRow(parentId);
        }
      }
    },
    [
      activatePrimary,
      collapsedFrameIds,
      focusRow,
      setFrameCollapsed,
      visibleItemMap,
      visibleItems,
    ],
  );

  const handleRename = useCallback(
    (id: string, newName: string) => {
      const liveNode = useCanvasStore
        .getState()
        .nodes.find((candidate) => candidate.id === id);
      if (liveNode?.type === 'spacePreview') {
        const targetCanvasId = getSpacePreviewTargetId(liveNode);
        if (!targetCanvasId) return Promise.resolve(false);
        return renameSpaceShortcutTarget(targetCanvasId, newName);
      }
      return tryRename('node', id, newName);
    },
    [tryRename],
  );

  const handleToggleCollapse = useCallback(
    (id: string) => {
      toggleFrameCollapse(id);
    },
    [toggleFrameCollapse],
  );

  const handleToggleLock = useCallback(
    (id: string) => {
      toggleNodeLock(id);
    },
    [toggleNodeLock],
  );

  const { externalItems, sortableItems } = useMemo(() => {
    const ext: DataSourceTreeItem[] = [];
    const sort: DataSourceTreeItem[] = [];
    for (const item of visibleItems) {
      if (item.externalRelativePath) ext.push(item);
      else sort.push(item);
    }
    return { externalItems: ext, sortableItems: sort };
  }, [visibleItems]);

  const sortableIds = useMemo(
    () => sortableItems.map((i) => i.id),
    [sortableItems],
  );

  const importExternal = useExternalImportsStore((s) => s.importItem);
  const externalByPath = useExternalImportsStore((s) => s.pending);

  const handleImport = useCallback(
    (relativePath: string) => {
      const item = externalByPath.find((i) => i.relativePath === relativePath);
      if (item) void importExternal(item);
    },
    [externalByPath, importExternal],
  );

  // Build lookup map once for efficient parent-chain traversal
  // (defined above, near `itemById`, so the drag-over anchor resolver
  // can use it).

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={collisionDetection}
      onDragStart={handleDragStart}
      onDragOver={handleDragMove}
      onDragMove={handleDragMove}
      onDragCancel={handleDragCancel}
      onDragEnd={handleDragEnd}
    >
      <div className="overflow-hidden">
        <div
          ref={treeRef}
          role="tree"
          aria-label={t('layers.title')}
          aria-multiselectable="true"
          className="flex flex-col"
        >
          <SortableContext
            items={sortableIds}
            strategy={verticalListSortingStrategy}
          >
            {sortableItems.map((item) => {
              // Filter mode flattens the list to depth 0 and renders a
              // pure result set, so chevrons / drag are both meaningless
              // and confusing — we force them off here.
              const isCollapsible =
                !isFilterActive &&
                (item.node.type === 'frame' || item.node.type === 'group');
              const isCollapsed = isFrameCollapsed(item.id);
              const isSelfLocked = Boolean(item.node.data?.locked);

              // Check if this node is inside a locked frame
              let isParentLocked = false;
              let parentId = item.node.parentId;
              while (parentId) {
                const parent = visibleItemMap.get(parentId);
                if (parent && Boolean(parent.node.data?.locked)) {
                  isParentLocked = true;
                  break;
                }
                parentId = parent?.node.parentId;
              }

              const isLocked = isSelfLocked || isParentLocked;
              const isDraggingDisabled = isParentLocked || isFilterActive;
              const isDropAnchor = dropTarget?.id === item.id;
              const rowDropIntent = isDropAnchor ? dropTarget.intent : null;
              const rowDropIntentDepth = isDropAnchor
                ? dropTarget.depth
                : undefined;
              const isIntoFrameHighlight =
                dropTarget?.highlightFrameId === item.id;

              const liveNode = hierarchyNodeById.get(item.id);
              const canRename =
                item.node.type === 'spacePreview'
                  ? canRenameSpacePreviewNode(liveNode, canWrite && !isLocked)
                  : canWrite && !isLocked;

              return (
                <SortableRow
                  key={item.id}
                  item={item}
                  liveNode={liveNode}
                  canvasId={canvasId}
                  canWrite={canWrite}
                  isDirectlySelected={selectedIdSet.has(item.id)}
                  isBatchSelected={
                    hasExplicitBatchSelection && selectedIdSet.has(item.id)
                  }
                  isHighlighted={highlightedIdSet.has(item.id)}
                  tabIndex={focusedId === item.id ? 0 : -1}
                  isCollapsible={isCollapsible}
                  isCollapsed={isCollapsed}
                  isLocked={isLocked}
                  canRename={canRename}
                  isDraggingDisabled={isDraggingDisabled}
                  isDragging={draggingIds.has(item.id)}
                  isDragActive={draggingIds.size > 0}
                  dropIntent={rowDropIntent}
                  dropIntentDepth={rowDropIntentDepth}
                  isIntoFrameHighlight={isIntoFrameHighlight}
                  getIcon={getIcon}
                  getDisplayName={getDisplayName}
                  getBatchMenuNodeIds={getBatchMenuNodeIds}
                  onClearBatchSelection={handleClearBatchSelection}
                  onMenuOpenChange={handleRowMenuOpenChange}
                  onSelect={handleSelect}
                  onFocus={setFocusedId}
                  onKeyDown={handleRowKeyDown}
                  onRename={handleRename}
                  onToggleCollapse={handleToggleCollapse}
                  onToggleLock={handleToggleLock}
                />
              );
            })}
          </SortableContext>

          {externalItems.map((item) => {
            const relativePath = item.externalRelativePath ?? '';
            return (
              <TreeRowItem
                key={item.id}
                depth={0}
                icon={getIcon(item.node)}
                label={getDisplayName(item.node)}
                isExternal
                isDragActive={draggingIds.size > 0}
                role="treeitem"
                aria-level={1}
                aria-disabled
                tabIndex={-1}
                onImport={() => handleImport(relativePath)}
              />
            );
          })}

          {visibleItems.length === 0 && (
            <EmptyState message={emptyText} className="px-3 py-2" />
          )}
        </div>
      </div>
    </DndContext>
  );
};
