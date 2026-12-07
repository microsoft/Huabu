// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Web-only UI intent types and resolvers.
 *
 * A CanvasUiIntent represents a high-level user gesture that must be resolved
 * into explicit CanvasCommand(s) before execution. Resolution reads UI-only
 * state (selection, clipboard, drag context) and produces a CanvasExecution.
 *
 * Every user-facing action flows through an intent so that trace generation
 * happens uniformly at the intent level (not inside command handlers).
 */

import {
  admitSiblingReorder,
  canParentNode,
  getAncestorIds,
  getTopLevelIds,
} from '@huabu/shared/canvas-engine';

import {
  resolveAddNodes,
  resolveDisconnectEdge,
  resolveGroupRectIntoFrame,
  resolveGroupSelectionIntoFrame,
  resolveMoveNoteBlockIntoNote,
  resolveMoveNoteExcerpt,
  resolveMoveSketchStrokesToRegion,
  resolveNodeDragStop,
  resolvePasteClipboard,
  resolveSelectNodes,
} from './resolvers';
import { resolveSetCardScale } from './resolvers/resolveSetCardScale';
import {
  computeNodeEditDiff,
  extractNodeRef,
  extractSnippet,
  getDescendantIds,
  getSelectedNodeIds,
} from './utils';

import type { DragDecision } from '@/handler/snap/snapSession';
import type {
  CanvasAlignDirection,
  CanvasCommand,
  CanvasNodeId,
  FrameLayoutMode,
  FrameSizing,
  NodeSize,
  CanvasNodeType,
  Point,
  RecentAction,
  EdgeStyle,
} from '@huabu/shared';
import type {
  StructuredDropTarget,
  StructuredGutterSizes,
} from '@huabu/shared/canvas-engine';
import type { Edge, Node } from '@xyflow/react';

// ---------------------------------------------------------------------------
// Flow rect
// ---------------------------------------------------------------------------

export interface CanvasFlowRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type CanvasUiSelectionMode = 'replace' | 'toggle';

export interface AddNodeInput {
  id?: CanvasNodeId;
  nodeType: CanvasNodeType;
  data?: Record<string, unknown>;
  size?: NodeSize;
  naturalDimensions?: { width: number; height: number };
  parentId?: CanvasNodeId | null;
  /**
   * Top-left anchor of the new node and the point used for frame
   * hit-testing.
   *
   * Providing `placementPoint` is a contract that the caller has chosen
   * the node's position (drag-drop, paste, toolbar click, sketch overlay,
   * group-into-frame, etc.). When omitted the resolver falls back to the
   * unobscured viewport centre (or the stored viewport while unmounted), so
   * a final explicit position is always emitted in the `CREATE_NODES`
   * command. Without either viewport it uses `(0, 0)` and reveals the node
   * once Canvas is ready — the shared engine has no layout fallback.
   */
  placementPoint?: Point;
  /**
   * Create-time selection hint, passed straight through to the
   * `CREATE_NODES` input. `false` never selects (e.g. sketch draw, so a
   * freshly drawn stroke does not steal selection and interrupt drawing);
   * `true` always selects, overriding the default `question` exclusion
   * (e.g. paste / duplicate); omitted uses the default (non-`question`
   * selects, `question` does not).
   */
  selectOnCreate?: boolean;
}

// ---------------------------------------------------------------------------
// UiIntent union
// ---------------------------------------------------------------------------

export type CanvasUiIntent =
  // --- Composite gestures (need resolvers) ---
  | { type: 'GROUP_SELECTION_INTO_FRAME'; frameLabel?: string }
  | {
      type: 'GROUP_RECT_INTO_FRAME';
      flowRect: CanvasFlowRect;
      frameLabel?: string;
    }
  | {
      type: 'PASTE_CLIPBOARD';
      flowPosition?: Point;
      clipboardNodes: Node[];
      clipboardEdges?: Edge[];
    }
  | {
      type: 'NODE_DRAG_STOP';
      draggedNodeIds: string[];
      pointerFlowPosition?: Point;
      zoom?: number;
      /** Release-validated insertion intent, or an ordinary track hint for gutters. */
      masonryDrop?: {
        nodeId: string;
        frameId: string;
        target: StructuredDropTarget;
        rowTarget?: StructuredDropTarget;
        draggedNodeIds?: string[];
      };
      /**
       * When true, the user was holding Space at drag-stop (the "opt
       * out of auto-reparent" gesture). The resolver should leave
       * every dragged node's `parentId` untouched and skip both
       * auto-frame entry and auto-unframe exit — only the new
       * position should be committed.
       */
      bypassReparent?: boolean;
      /**
       * Allow entry into a nested Frame. Without this override, child Frames
       * are frozen as complete nodes. Set by Cmd on macOS or Ctrl on
       * Windows/Linux.
       */
      allowNestedFrameEntry?: boolean;
      /**
       * Per-dragged-node frame-membership decisions captured by the
       * live preview tick (`onNodeDrag` rAF callback). When present,
       * the resolver MUST use these verbatim — bypassing its own
       * `wouldUnframe` / `wouldAutoFrame` recomputation — so the
       * committed result always matches the **last rendered preview**
       * the user saw, even when smart-snap rewrote the dragged node's
       * position or the mouseup pointer drifted past the halo edge in
       * the ≤16 ms between the last `rAF` tick and release.
       *
       * Absent when no rAF tick ran during the drag (e.g. instant
       * click-release). In that case the resolver falls back to
       * fresh recomputation against the current store state.
       */
      cachedDecisions?: Map<string, DragDecision>;
    }
  | {
      type: 'SELECT_NODES';
      nodeIds: string[];
      mode?: CanvasUiSelectionMode;
    }
  | {
      type: 'ALIGN_SELECTED_NODES';
      direction: CanvasAlignDirection;
    }
  | {
      type: 'DISTRIBUTE_SELECTED_NODES';
    }
  | {
      type: 'REORDER_SELECTED_NODES';
      to: 'top' | 'bottom';
    }
  // --- Direct-mapping intents (operands are already explicit) ---
  | {
      type: 'ADD_NODES';
      inputs: AddNodeInput[];
    }
  | {
      // Drag-MOVE of an excerpt: atomically creates `newNote` AND
      // overwrites the source note's content with the pre-computed
      // `sourceContentAfterMove`, all in a single undo entry. The
      // COPY variant of the same gesture goes through ADD_NODES.
      type: 'MOVE_NOTE_EXCERPT';
      sourceNodeId: string;
      sourceContentAfterMove: string;
      newNote: AddNodeInput;
    }
  | {
      /**
       * Cross-note block drop. Atomically:
       *   - replaces source note's `content` with `sourceContentAfterMove`
       *     (so the dragged block disappears from its origin), AND
       *   - replaces target note's `content` with
       *     `targetContentAfterInsert` (the caller has already stitched
       *     the dragged Markdown into the right place).
       *
       * One undo entry. When the gesture is a COPY (modifier held —
       * Option on macOS, Ctrl on Windows / Linux), callers should
       * issue a plain `UPDATE_NODE_DATA` on the target instead — the
       * source must stay untouched.
       */
      type: 'MOVE_NOTE_BLOCK_INTO_NOTE';
      sourceNodeId: string;
      sourceContentAfterMove: string;
      targetNodeId: string;
      targetContentAfterInsert: string;
    }
  | { type: 'DELETE_NODES'; nodeIds: string[]; edgeIds?: string[] }
  | { type: 'UPDATE_NODE_DATA'; nodeId: string; patch: Record<string, unknown> }
  | {
      /** Absolute percentage of QUESTION_NODE_DEFAULT_FONT_SIZE, in [10, 1000]. */
      type: 'SET_CARD_SCALE';
      nodeId: string;
      percent: number;
    }
  | {
      type: 'CONNECT_EDGE';
      source: string;
      target: string;
      style?: EdgeStyle;
    }
  | { type: 'DISCONNECT_EDGE'; edgeIds: string[] }
  | {
      type: 'RESIZE_NODE';
      items: Array<{
        nodeId: string;
        // `height: 'auto'` hands ownership back to the renderer, which
        // materializes a concrete number from the node's stored
        // measurement hint. Omitting it means the same thing.
        size?: { width: number; height?: number | 'auto' };
        position?: { x: number; y: number };
      }>;
      /**
       * `true` for per-paint gesture *preview* ticks (the rAF-coalesced
       * live resize dispatch). The commands still execute so the
       * column/row grid solver re-flows during the drag, but
       * `dispatchUiIntent` skips behavioural-event + recent-action
       * recording for these so a single resize gesture doesn't emit one
       * persisted event per animation frame. The authoritative end-of-
       * gesture commit (`setNodeGeometry`) carries no flag and records
       * exactly one event.
       */
      preview?: boolean;
      /** Resize-start gutter plan; consumed only by transient previews. */
      frozenStructuredGutters?: ReadonlyMap<string, StructuredGutterSizes>;
    }
  | {
      type: 'REORDER_NODES_RELATIVE';
      nodeIds: string[];
      overId: string;
      position?: 'before' | 'after';
    }
  | { type: 'DISSOLVE_FRAME'; frameId: string }
  | { type: 'TOGGLE_NODE_LOCK'; nodeId: string }
  | {
      /**
       * Change a frame's layout mode and / or sizing policy. The
       * resolver folds the data patch and the resulting re-flow into
       * one batch so they share an undo step.
       *
       * Fields are independently optional in spirit:
       *  - `mode` is required (single source of truth for the
       *    structured-children axis);
       *  - `gridCount` is the track count — columns for `column` and
       *    `grid`, rows for `row`. Omit it when only changing `mode`,
       *    so the engine re-derives the structure from geometry;
       *  - `gridRowCount` is honoured only for `grid`;
       *  - `sizing` toggles the frame-size policy and is independent
       *    of `mode`. Omit to keep the frame's current sizing.
       */
      type: 'SET_FRAME_LAYOUT_MODE';
      frameId: string;
      mode: FrameLayoutMode;
      gridCount?: number;
      /** Minimum row bands for `grid` — only ever adds blank rows. */
      gridRowCount?: number;
      sizing?: FrameSizing;
    }
  | {
      type: 'MOVE_NODES_INTO_FRAME';
      nodeIds: string[];
      frameId: string;
      reorderTarget?: { nodeId: string; position: 'before' | 'after' };
    }
  | {
      type: 'MOVE_NODES_OUT_OF_FRAME';
      nodeIds: string[];
      reorderTarget?: { nodeId: string; position: 'before' | 'after' };
    }
  | {
      /**
       * Stroke-level split / cross-region move (Stage 4B). Pulls the
       * given strokes out of their source region(s) and re-homes them
       * either into an existing region (`targetNodeId`) or a brand-new
       * region (`targetNodeId === null`, a split). Source regions that
       * lose every stroke are deleted; the whole thing is one undo entry.
       */
      type: 'MOVE_SKETCH_STROKES_TO_REGION';
      /** Per-source stroke ids being moved (a lasso may span regions). */
      sources: Array<{ nodeId: string; strokeIds: string[] }>;
      /** Flow-space translation the user dragged the selection by. */
      dropDelta: { dx: number; dy: number };
      /** Existing region to merge into, or `null` to split into a new region. */
      targetNodeId: string | null;
      /**
       * Flow-space drop point — used only for the split case to auto-pick
       * the new region's parent frame (`resolveFrameAtPoint`). Ignored on
       * merge, where the strokes adopt the target's own parent.
       */
      dropPoint: Point;
    }
  | { type: 'CONVERT_NODE_TYPE'; nodeId: string; to: 'text' | 'note' };

// ---------------------------------------------------------------------------
// Resolver result — commands + trace
// ---------------------------------------------------------------------------

export interface UiIntentResolution {
  commands: CanvasCommand[];
  /** Rejected gestures must notify the user without executing commands. */
  rejectionKey?: 'layers.invalidFrameDrop' | 'layers.invalidReorderSelection';
  /** Trace entries to record for this intent. */
  trace: RecentAction[];
  /**
   * UI-only request to begin editing a node after its commands execute.
   * The store maps this to the node type's editing surface.
   */
  editNodeId?: string;
  /** Reveal newly created, automatically placed nodes after the canvas is ready. */
  revealNodeIds?: string[];
  /**
   * UI-only presentation request that bypasses the command pipeline.
   *
   * Flows through the intent system for trace uniformity even though it is
   * not part of the canvas graph. `dispatchUiIntent` hands this to the
   * preview workspace rather than setting panel state directly.
   */
}

// ---------------------------------------------------------------------------
// UI state slice needed by resolvers
// ---------------------------------------------------------------------------

export interface UiResolverState {
  nodes: Node[];
  edges: Edge[];
  /**
   * Flow-space coordinate of the live mounted Canvas viewport centre. Filled
   * in by `dispatchUiIntent` only when React Flow and the canvas wrapper are
   * mounted with a non-empty visible area. Resolvers use it as the anchor when
   * a new node has no explicit `placementPoint` (e.g. "Add as note" from a
   * chat panel), so the node lands in the unobscured visible area.
   */
  viewportCenter?: Point;
  /**
   * Fallback flow-space centre derived from a stored/retained `viewport` when
   * Canvas is unmounted (e.g. Studio or Fullscreen Preview). Used only when no
   * root nodes exist yet, so repeated creations while Canvas is unmounted step
   * cleanly to the right of existing root nodes instead of overlapping on a
   * frozen viewport centre.
   */
  savedViewportCenter?: Point;
}

// ---------------------------------------------------------------------------
// Resolver entry point
// ---------------------------------------------------------------------------

/**
 * Resolve a web-only UI intent into commands + trace.
 *
 * The returned resolution contains one or more explicit CanvasCommands
 * and the trace entries that describe the user action for the LLM.
 */
export function resolveUiIntent(
  intent: CanvasUiIntent,
  ui: UiResolverState,
): UiIntentResolution {
  switch (intent.type) {
    case 'GROUP_SELECTION_INTO_FRAME':
      return resolveGroupSelectionIntoFrame(intent, ui);
    case 'GROUP_RECT_INTO_FRAME':
      return resolveGroupRectIntoFrame(intent, ui);
    case 'PASTE_CLIPBOARD':
      return resolvePasteClipboard(intent, ui);
    case 'NODE_DRAG_STOP':
      return resolveNodeDragStop(intent, ui);
    case 'SELECT_NODES':
      return resolveSelectNodes(intent, ui);
    case 'ALIGN_SELECTED_NODES': {
      const selectedIds = getSelectedNodeIds(ui.nodes);
      return {
        commands: [
          {
            type: 'ALIGN_NODES',
            nodeIds: selectedIds as CanvasNodeId[],
            direction: intent.direction,
          },
        ],
        trace: [],
      };
    }
    case 'DISTRIBUTE_SELECTED_NODES': {
      const selectedIds = getSelectedNodeIds(ui.nodes);
      return {
        commands: [
          { type: 'DISTRIBUTE_NODES', nodeIds: selectedIds as CanvasNodeId[] },
        ],
        trace: [],
      };
    }
    case 'REORDER_SELECTED_NODES':
      return resolveReorderSelected(intent, ui);
    case 'ADD_NODES':
      return resolveAddNodes(intent, ui);
    case 'MOVE_NOTE_EXCERPT':
      return resolveMoveNoteExcerpt(intent, ui);
    case 'MOVE_NOTE_BLOCK_INTO_NOTE':
      return resolveMoveNoteBlockIntoNote(intent, ui);
    case 'MOVE_SKETCH_STROKES_TO_REGION':
      return resolveMoveSketchStrokesToRegion(intent, ui);
    case 'DELETE_NODES':
      return resolveDeleteNodes(intent, ui);
    case 'UPDATE_NODE_DATA':
      return resolveUpdateNodeData(intent, ui);
    case 'SET_CARD_SCALE':
      return resolveSetCardScale(intent, ui);
    case 'CONNECT_EDGE':
      return resolveConnectEdge(intent, ui);
    case 'DISCONNECT_EDGE':
      return resolveDisconnectEdge(intent, ui);
    case 'RESIZE_NODE':
      return resolveResizeNode(intent, ui);
    case 'REORDER_NODES_RELATIVE':
      return resolveReorderNodesRelative(intent, ui);
    case 'DISSOLVE_FRAME':
      return resolveDissolveFrame(intent, ui);
    case 'TOGGLE_NODE_LOCK':
      return resolveToggleNodeLock(intent, ui);
    case 'SET_FRAME_LAYOUT_MODE':
      return resolveSetFrameLayoutMode(intent, ui);
    case 'MOVE_NODES_INTO_FRAME':
      return resolveMoveNodesIntoFrame(intent, ui);
    case 'MOVE_NODES_OUT_OF_FRAME':
      return resolveMoveNodesOutOfFrame(intent, ui);
    case 'CONVERT_NODE_TYPE': {
      const node = ui.nodes.find((n) => n.id === intent.nodeId);
      if (!node) return { commands: [], trace: [] };
      return {
        commands: [
          {
            type: 'CHANGE_NODE_TYPE',
            nodeId: intent.nodeId as CanvasNodeId,
            to: intent.to,
          },
        ],
        trace: [{ action: 'node_edited', node: extractNodeRef(node) }],
      };
    }
  }
}

// ---------------------------------------------------------------------------
// Local resolvers (medium complexity — not worth separate files)
// ---------------------------------------------------------------------------

function resolveReorderSelected(
  intent: Extract<CanvasUiIntent, { type: 'REORDER_SELECTED_NODES' }>,
  ui: UiResolverState,
): UiIntentResolution {
  const selectedIds = getSelectedNodeIds(ui.nodes);
  const selectedNodes = ui.nodes.filter((n) => selectedIds.includes(n.id));
  // The command rejects a selection that spans containers or includes a
  // locked layer; say so instead of letting the shortcut do nothing.
  if (
    selectedIds.length > 0 &&
    !admitSiblingReorder(
      ui.nodes,
      getTopLevelIds(ui.nodes, selectedIds),
      intent.to,
    ).valid
  ) {
    return {
      commands: [],
      trace: [],
      rejectionKey: 'layers.invalidReorderSelection',
    };
  }

  return {
    commands:
      selectedIds.length === 0
        ? []
        : [
            {
              type: 'REORDER_NODES',
              nodeIds: selectedIds as CanvasNodeId[],
              to: intent.to,
            },
          ],
    trace:
      selectedNodes.length > 0
        ? [
            {
              action: 'nodes_reordered',
              nodes: selectedNodes.map(extractNodeRef),
            },
          ]
        : [],
  };
}

function resolveDeleteNodes(
  intent: Extract<CanvasUiIntent, { type: 'DELETE_NODES' }>,
  ui: UiResolverState,
): UiIntentResolution {
  const toDelete = ui.nodes.filter((n) => intent.nodeIds.includes(n.id));
  const disconnected = intent.edgeIds?.length
    ? resolveDisconnectEdge(
        { type: 'DISCONNECT_EDGE', edgeIds: intent.edgeIds },
        ui,
      )
    : { commands: [], trace: [] };
  return {
    // The edges go first. Deleting a node removes its edges, and an edge
    // named after that is gone: `DISCONNECT_EDGES` would report `not-found`
    // and the gesture, which is one edit, would be refused as a whole.
    commands: [
      ...disconnected.commands,
      {
        type: 'DELETE_NODES',
        nodeIds: intent.nodeIds as CanvasNodeId[],
      },
    ],
    trace: [
      ...(toDelete.length > 0
        ? [
            {
              action: 'nodes_deleted' as const,
              nodes: toDelete.map((n) => ({
                ...extractNodeRef(n),
                snippet: extractSnippet(n),
              })),
            },
          ]
        : []),
      ...disconnected.trace,
    ],
  };
}

function resolveUpdateNodeData(
  intent: Extract<CanvasUiIntent, { type: 'UPDATE_NODE_DATA' }>,
  ui: UiResolverState,
): UiIntentResolution {
  const node = ui.nodes.find((n) => n.id === intent.nodeId);
  // Compute a structural diff when the patch touches the `content`
  // string field — gives the agent a sense of what kind of edit
  // happened (append vs rewrite vs trim) without leaking node body
  // text into the action log.
  const beforeContent = (node?.data as Record<string, unknown> | undefined)
    ?.content;
  const editDiff =
    intent.patch.content !== undefined
      ? computeNodeEditDiff(beforeContent, intent.patch.content)
      : undefined;
  return {
    commands: [
      {
        type: 'MERGE_NODE_DATA',
        patches: [
          { nodeId: intent.nodeId as CanvasNodeId, patch: intent.patch },
        ],
      },
    ],
    trace: node
      ? [
          {
            action: 'node_edited',
            node: extractNodeRef(node),
            ...(editDiff ? { edit: editDiff } : {}),
          },
        ]
      : [],
  };
}

function resolveConnectEdge(
  intent: Extract<CanvasUiIntent, { type: 'CONNECT_EDGE' }>,
  ui: UiResolverState,
): UiIntentResolution {
  const sourceNode = ui.nodes.find((n) => n.id === intent.source);
  const targetNode = ui.nodes.find((n) => n.id === intent.target);
  return {
    commands: [
      {
        type: 'CONNECT_NODES',
        edges: [
          {
            source: intent.source as CanvasNodeId,
            target: intent.target as CanvasNodeId,
            ...(intent.style && { style: intent.style }),
          },
        ],
      },
    ],
    trace:
      sourceNode && targetNode
        ? [
            {
              action: 'node_connected',
              source: extractNodeRef(sourceNode),
              target: extractNodeRef(targetNode),
            },
          ]
        : [],
  };
}

function resolveResizeNode(
  intent: Extract<CanvasUiIntent, { type: 'RESIZE_NODE' }>,
  ui: UiResolverState,
): UiIntentResolution {
  const trace: RecentAction[] = [];
  // Pick the first item that has a fully-specified size for the trace entry;
  // height-less updates (used to clear an explicit height) are not recorded.
  const primary = intent.items.find(
    (i) => i.size && typeof i.size.height === 'number',
  );
  if (primary?.size && typeof primary.size.height === 'number') {
    const node = ui.nodes.find((n) => n.id === primary.nodeId);
    if (node) {
      trace.push({
        action: 'node_resized',
        node: extractNodeRef(node),
        width: primary.size.width,
        height: primary.size.height,
      });
    }
  }
  return {
    commands: [
      {
        type: 'SET_NODE_GEOMETRY',
        items: intent.items.map((item) => ({
          nodeId: item.nodeId as CanvasNodeId,
          ...(item.size && { size: item.size }),
          ...(item.position && { position: item.position }),
        })),
      },
    ],
    trace,
  };
}

function movingSubtreeIds(allNodes: Node[], nodeIds: string[]): Set<string> {
  const ids = new Set(nodeIds);
  const nodes = allNodes.filter((n) => ids.has(n.id));
  for (const node of nodes) {
    if (node.type === 'frame' || node.type === 'group') {
      for (const descendantId of getDescendantIds(allNodes, node.id)) {
        ids.add(descendantId);
      }
    }
  }
  return ids;
}

function resolveReorderNodesRelative(
  intent: Extract<CanvasUiIntent, { type: 'REORDER_NODES_RELATIVE' }>,
  ui: UiResolverState,
): UiIntentResolution {
  const ids = movingSubtreeIds(ui.nodes, intent.nodeIds);
  const sourceIds = new Set(intent.nodeIds);
  const nodes = ui.nodes.filter((n) => sourceIds.has(n.id));
  const target = ui.nodes.find((node) => node.id === intent.overId);
  const parentId = nodes[0]?.parentId ?? null;
  if (
    !target ||
    ids.has(target.id) ||
    (target.parentId ?? null) !== parentId ||
    !canMoveNodesToParent(ui.nodes, intent.nodeIds, parentId)
  ) {
    return { commands: [], trace: [], rejectionKey: 'layers.invalidFrameDrop' };
  }
  const pos = intent.position ?? 'before';
  return {
    commands: [
      {
        type: 'REORDER_NODES',
        nodeIds: [...ids] as CanvasNodeId[],
        to:
          pos === 'after'
            ? { after: intent.overId as CanvasNodeId }
            : { before: intent.overId as CanvasNodeId },
      },
    ],
    trace: [{ action: 'nodes_reordered', nodes: nodes.map(extractNodeRef) }],
  };
}

function resolveDissolveFrame(
  intent: Extract<CanvasUiIntent, { type: 'DISSOLVE_FRAME' }>,
  ui: UiResolverState,
): UiIntentResolution {
  const frame = ui.nodes.find((n) => n.id === intent.frameId);
  const children = ui.nodes.filter((n) => n.parentId === intent.frameId);
  return {
    commands: [
      {
        type: 'DISSOLVE_FRAME',
        frameId: intent.frameId as CanvasNodeId,
      },
    ],
    trace: frame
      ? [
          {
            action: 'frame_unframed',
            frame: extractNodeRef(frame),
            nodes: children.map(extractNodeRef),
          },
        ]
      : [],
  };
}

function resolveToggleNodeLock(
  intent: Extract<CanvasUiIntent, { type: 'TOGGLE_NODE_LOCK' }>,
  ui: UiResolverState,
): UiIntentResolution {
  const node = ui.nodes.find((n) => n.id === intent.nodeId);
  if (!node) {
    return { commands: [], trace: [] };
  }
  return {
    commands: [
      {
        type: 'SET_NODE_LOCKED',
        items: [
          { nodeId: intent.nodeId as CanvasNodeId, locked: !node.data?.locked },
        ],
      },
    ],
    trace: [],
  };
}

export function canMoveNodesToParent(
  nodes: Node[],
  nodeIds: string[],
  frameId: string | null,
): boolean {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const frame = frameId === null ? undefined : byId.get(frameId);
  const moving = nodeIds.map((id) => byId.get(id));
  if (
    moving.length === 0 ||
    moving.some(
      (node) =>
        !node ||
        node.data.locked ||
        (frameId !== null && !canParentNode(frame, node)),
    )
  )
    return false;
  const destinationAncestors = new Set(
    frameId === null ? [] : [frameId, ...getAncestorIds(byId, frameId)],
  );
  if (
    [...destinationAncestors].some(
      (id) => !byId.has(id) || byId.get(id)?.data.locked,
    )
  )
    return false;
  const parentId = moving[0]?.parentId ?? null;
  return moving.every(
    (node) =>
      node !== undefined &&
      (node.parentId ?? null) === parentId &&
      !destinationAncestors.has(node.id) &&
      !getAncestorIds(byId, node.id).some(
        (id) => !byId.has(id) || byId.get(id)?.data.locked,
      ),
  );
}

function resolveMoveNodesIntoFrame(
  intent: Extract<CanvasUiIntent, { type: 'MOVE_NODES_INTO_FRAME' }>,
  ui: UiResolverState,
): UiIntentResolution {
  const ids = new Set(intent.nodeIds);
  const nodes = ui.nodes.filter((n) => ids.has(n.id));
  const frame = ui.nodes.find((n) => n.id === intent.frameId);
  const subtreeIds = movingSubtreeIds(ui.nodes, intent.nodeIds);
  const target = intent.reorderTarget
    ? ui.nodes.find((node) => node.id === intent.reorderTarget?.nodeId)
    : undefined;
  if (
    !canMoveNodesToParent(ui.nodes, intent.nodeIds, intent.frameId) ||
    (intent.reorderTarget &&
      (!target ||
        target.parentId !== intent.frameId ||
        subtreeIds.has(target.id)))
  ) {
    return { commands: [], trace: [], rejectionKey: 'layers.invalidFrameDrop' };
  }
  const commands: CanvasCommand[] = [
    {
      type: 'SET_NODE_PARENT',
      nodeIds: nodes.map((node) => node.id as CanvasNodeId),
      parentId: intent.frameId as CanvasNodeId,
    },
    {
      type: 'REORDER_NODES',
      nodeIds: [...subtreeIds] as CanvasNodeId[],
      to: intent.reorderTarget
        ? intent.reorderTarget.position === 'after'
          ? { after: intent.reorderTarget.nodeId as CanvasNodeId }
          : { before: intent.reorderTarget.nodeId as CanvasNodeId }
        : 'top',
    },
  ];
  // SET_NODE_PARENT marks both frames for the executor's final layout pass,
  // which sees all moved children with their converted parent-local geometry.
  return {
    commands,
    trace: frame
      ? nodes.map((node) => ({
          action: 'node_framed' as const,
          node: extractNodeRef(node),
          frame: extractNodeRef(frame),
        }))
      : [],
  };
}

function resolveMoveNodesOutOfFrame(
  intent: Extract<CanvasUiIntent, { type: 'MOVE_NODES_OUT_OF_FRAME' }>,
  ui: UiResolverState,
): UiIntentResolution {
  const ids = new Set(intent.nodeIds);
  const nodes = ui.nodes.filter((node) => ids.has(node.id));
  const frame = nodes[0]?.parentId
    ? ui.nodes.find((node) => node.id === nodes[0].parentId)
    : undefined;
  const subtreeIds = movingSubtreeIds(ui.nodes, intent.nodeIds);
  const target = intent.reorderTarget
    ? ui.nodes.find((node) => node.id === intent.reorderTarget?.nodeId)
    : undefined;
  if (
    !frame ||
    !canMoveNodesToParent(ui.nodes, intent.nodeIds, null) ||
    (intent.reorderTarget &&
      (!target || target.parentId || subtreeIds.has(target.id)))
  ) {
    return { commands: [], trace: [], rejectionKey: 'layers.invalidFrameDrop' };
  }
  const commands: CanvasCommand[] = [
    {
      type: 'SET_NODE_PARENT',
      nodeIds: nodes.map((node) => node.id as CanvasNodeId),
      parentId: null,
    },
  ];
  if (intent.reorderTarget) {
    commands.push({
      type: 'REORDER_NODES',
      nodeIds: [...subtreeIds] as CanvasNodeId[],
      to:
        intent.reorderTarget.position === 'after'
          ? { after: intent.reorderTarget.nodeId as CanvasNodeId }
          : { before: intent.reorderTarget.nodeId as CanvasNodeId },
    });
  }
  return {
    commands,
    trace: nodes.map((node) => ({
      action: 'node_unframed' as const,
      node: extractNodeRef(node),
      frame: extractNodeRef(frame),
    })),
  };
}

function resolveSetFrameLayoutMode(
  intent: Extract<CanvasUiIntent, { type: 'SET_FRAME_LAYOUT_MODE' }>,
  _ui: UiResolverState,
): UiIntentResolution {
  // The executor's end-of-batch structured-relayout pass picks the
  // frame up via `affectedFrameIds` and does the reflow + fit in one
  // pass — no follow-up commands needed.
  return {
    commands: [
      {
        type: 'SET_FRAME_LAYOUT',
        frameId: intent.frameId as CanvasNodeId,
        mode: intent.mode,
        ...(typeof intent.gridCount === 'number' && {
          gridCount: intent.gridCount,
        }),
        ...(typeof intent.gridRowCount === 'number' && {
          gridRowCount: intent.gridRowCount,
        }),
        ...(intent.sizing && { sizing: intent.sizing }),
      },
    ],
    trace: [],
  };
}
