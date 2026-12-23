// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

export {
  readTrackKey,
  settleTrackKeys,
  trackKeyChanges,
  withDistinctTrackKeys,
} from './autoLayout/layoutOrder.js';
export {
  withMasonryLayoutOrder,
  planStructuredDrag,
  getGridDragGroup,
  gridDragRequests,
  describeFrameLayout,
} from './autoLayout/gridLayout.js';

export {
  MD_BACKED_NODE_TYPES,
  NODE_CONTENT_KEYS,
  TEXT_BEARING_NODE_TYPES,
} from './nodeContentFields.js';

/**
 * @huabu/shared/canvas-engine — pure, server-portable canvas command engine.
 *
 * This subpath export bundles the executor, command handlers, runtime types,
 * auto-layout, and supporting utilities. The package is intentionally free
 * of browser-only runtime dependencies (DOM, ReactFlow runtime, etc.) so
 * the same engine can run in a Node.js context (e.g. headless executor on
 * the server).
 *
 * `@xyflow/react` is allowed for type-only imports (Node / Edge shapes);
 * the runtime entry of that package is forbidden — see `eslint.config.mjs`.
 */

// ── Executor + runtime types ──────────────────────────────────────────────
export * from './utils/inkSigil.js';
export { routeOrthogonalEdge } from './utils/orthogonalRouting.js';
export type {
  OrthogonalPoint,
  OrthogonalRect,
  OrthogonalSide,
  OrthogonalRoute,
  OrthogonalRouteOptions,
} from './utils/orthogonalRouting.js';
export {
  mergeNodeProperties,
  hasValidNodeProperties,
  isNodeProperties,
  orderedPropertyKeys,
} from './nodeProperties.js';
export {
  computeAdjacentNodePlacement,
  type NodePlacementBounds,
  type NodePlacementSide,
} from './utils/nodePlacement.js';
export {
  SPACE_SHORTCUT_SIZE,
  clampSpaceShortcutWidth,
  spaceShortcutScale,
  normalizeSpaceShortcut,
} from './utils/spaceShortcut.js';
export {
  AGENT_NODE_OWNED_DATA_KEYS,
  AGENT_NODE_PREPARATION_KEYS,
  hasAgentNodeOwnedData,
  projectAgentNodeEditableData,
  preserveAgentNodeOwnedData,
  replayAgentNodeEditableData,
  changesAgentNodePreparation,
} from './agentNodeOwnership.js';
export { isRefusedResult } from '../types/canvas/execution.js';
export {
  executeCanvasCommands,
  executeCanvasEdits,
  type ExecutorOutput,
  type ExecutorOptions,
} from './executor.js';
export {
  collectCommandIds,
  commandReadTargets,
  type CommandReadTargets,
} from './commandTargets.js';
export {
  advanceNodeStamps,
  createReadVersionAdmission,
  type NodeStamp,
  type ReadStamps,
  type ReadVersionAdmission,
  type ReadVersionEdit,
  type StampAuthor,
} from './readVersion.js';
export type {
  CanvasNode,
  CanvasEdge,
  CanvasReadState,
  CanvasWriteResult,
  PendingEffects,
} from './interfaces.js';

// ── Shared post-commit cleanups (host-agnostic) ───────────────────────────
export {
  applySharedPostEffects,
  applySharedPostEffectsFromWriteResult,
  type SharedPostEffectsInput,
  type SharedPostEffectsOutput,
} from './postEffects.js';

// ── Deltas (server → client wire diff) ────────────────────────────────────
export {
  type Delta,
  type NodeFields,
  applyDeltas,
  invertDelta,
  isWholeNode,
  mergeNodeFields,
  nodeFieldChanges,
  replacedNodeType,
  replayChangedData,
  slimDelta,
  slimDeltas,
  toWireDeltas,
} from './delta.js';
export {
  type SiblingReorderAdmission,
  type SiblingReorderTarget,
  admitSiblingReorder,
} from './siblingOrder.js';
export {
  diffCanvasState,
  TRANSIENT_NODE_FIELDS,
  TRANSIENT_EDGE_FIELDS,
  stripTransientNodeFields,
  stripTransientEdgeFields,
} from './diff.js';

// ── Change records (delta-derived revert summary) ─────────────────────────
export {
  type CanvasChangeRecord,
  type CanvasChangeKind,
  extractCanvasChanges,
  coalesceChanges,
  fingerprintNodeFields,
  CONTENT_REVISION_KEYS,
  nodeRevision,
  nodeRevisionOf,
  invertDeltas,
  isChangeStale,
} from './change.js';

// ── Agent sources (which conversations made or changed a node) ────────────
export {
  AGENT_SOURCES_KEY,
  AGENT_SOURCES_LIMIT,
  keepAgentSources,
  readAgentSources,
  recordAgentSource,
  stampAgentSources,
  withoutAgentSources,
} from './agentSources.js';

// ── Command registry (handler / meta maps) ────────────────────────────────
export {
  HANDLERS,
  COMMAND_META,
  type CommandHandler,
  type CommandHandlerResult,
  type CommandDefinition,
} from './commands/index.js';
export { isAllowedFor } from './commandScope.js';

// ── Frame grid layout (column / row / grid child packing) ───────────────
// The engine no longer ships a fallback layout for free-form nodes — every
// caller must commit to an explicit `position` in `CREATE_NODES`. The only
// structured layout that still lives here is
// the column / row / grid child packing for `frame` nodes.
export {
  applyColumnLayout,
  applyRowLayout,
  applyGridLayout,
  solveStructuredFrameLayout,
  applyStructuredFrameRelayout,
  getStructuredFrameGutterPlan,
  clampGridCount,
  readFrameGridConfig,
  resolveFrameTrackCount,
  pickColumnDropTarget,
  pickRowDropTarget,
  describeStructuredDropZone,
  planStructuredDrop,
  readFrameTrack,
  readFrameGridRow,
  type FrameAxis,
  type FrameGridAxis,
  type FrameGridLayoutResult,
  type StructuredGutterPlan,
  type StructuredGutterSizes,
  type StructuredDropTarget,
  type StructuredDropZone,
  type StructuredDropRequest,
  type StructuredDrag,
  type StructuredDragPlan,
  type StructuredDropAssignment,
  type StructuredDropContext,
  type StructuredDropContextRect,
  type StructuredReflowEntry,
  type DraggedNodeRect,
} from './autoLayout/gridLayout.js';

// ── Pure utilities re-exported for web consumers ──────────────────────────
export {
  GRID_SIZE,
  FRAME_POINTER_CAPTURE_MARGIN,
  snapToGrid,
  medianOfChildExtents,
} from './utils/constants.js';
export {
  FRAME_LAYOUT_CONFIG,
  FRAME_DEFAULT_ACCENT,
  frameResponsiveTierForSize,
  frameAccentToken,
  frameResponsiveMetricsForContentSize,
  frameResponsiveMetricsForSize,
  resolveFrameResponsiveLayout,
  type FrameResponsiveMetrics,
  type FrameResponsiveTier,
} from './frame/design.js';
export {
  stripMarkdown,
  markdownExcerptParagraphs,
  markdownExcerptRows,
  type MarkdownExcerptRow,
  markdownSearchTarget,
  markdownSummaryBlocks,
} from './utils/markdown.js';
export { structuredFrameResizeScale } from './frame/resize.js';
export { normalizeMathDelimiters } from './provenance/normalizeMathDelimiters.js';
export {
  type AutoHeightFreshness,
  type AutoHeightHintRead,
  type AutoHeightKey,
  type MeasuredSizeKey,
  type HeightKind,
  type HeightPolicy,
  HEIGHT_LAYOUT_VERSION,
  HEIGHT_QUANTIZATION_STEP,
  NODE_SHELL_INSET,
  autoHeightKey,
  autoHeightContentWidth,
  contentScaleFor,
  getFixedHeight,
  getHeightPolicy,
  getHeightRefWidth,
  intrinsicToLayoutHeight,
  isAlwaysAutoHeightType,
  isAutoHeightByDefaultType,
  isWidthOnlyNodeType,
  materializeAutoHeight,
  materializeAutoHeights,
  type TextBoxMetrics,
  QUESTION_BOX_METRICS,
  TEXT_BOX_METRICS,
  estimatedSizeKey,
  estimateNodeTextBox,
  estimateTextBoxHeight,
  measuredBoxFromHint,
  measuredSizeKey,
  quantizeHeight,
  readAutoHeightHint,
  readMeasuredSizeHint,
  resolveAutoLayoutHeight,
  resolveHeightMode,
} from './height/index.js';
export {
  getNodeDefaultSize,
  isAlwaysAutoHeightNodeType,
  getNodeSize,
  getLayoutNodeSize,
  getSketchRenderedSize,
} from './utils/nodeSizes.js';
export {
  NODE_TYPE_TO_PREFIX,
  extractLabelNumber,
  generateNextLabel,
  deduplicateLabel,
} from './utils/labels.js';
export {
  type AlignDirection,
  alignNodes,
  spreadNodes,
} from './utils/alignment.js';
export { type SelectionBounds, getSelectionBounds } from './utils/bounds.js';
export {
  type NestableNode,
  type ContainerFitResult,
  type ContainerInsets,
  type FitContainerOptions,
  normalizeTreeOrder,
  getAbsolutePosition,
  createAbsolutePositionGetter,
  indexById,
  getDescendantIds,
  getDescendantIdsOf,
  getAncestorIds,
  getTopLevelIds,
  canParentNode,
  isContainerNode,
  moveNodeIntoContainer,
  moveNodeOutOfContainer,
  computeContainerFit,
  applyContainerFit,
  assignNodeZIndices,
  edgeZIndex,
  orderByPaintKeys,
  readPaintKey,
  settlePaintOrder,
  withDistinctPaintKeys,
} from './container/index.js';
export {
  compareOrder,
  isOrderKey,
  keyBetween,
  keysBetween,
  keysInSequence,
} from './orderKey.js';
export { seedNodeOrder } from './seedOrder.js';
export {
  type UnframeResult,
  type FrameNodesOptions,
  type FrameNodesResult,
  type AutoFrameByOverlapOptions,
  type AutoUnframeByNonOverlapOptions,
  type FrameNodesInRectOptions,
  type FrameNodesInRectResult,
  type FitFrameOptions,
  type FrameFitResult,
  unframe,
  autoUnframeNodeByNonOverlap,
  wouldUnframe,
  wouldStickToStructuredFrame,
  wouldAutoFrame,
  autoFrameNodeByOverlap,
  frameNodes,
  moveNodeIntoFrame,
  frameNodesInRect,
  findFrameAtPoint,
  computeFrameFit,
  fitFrameToChildren,
  fitFrames,
  projectAffectedFrameGeometry,
  projectDragDepartures,
  draggedRectsInFrame,
  getFrameSizing,
  moveNodeOutOfFrame,
} from './frame/index.js';
export {
  DEFAULT_EDGE_STROKE_TOKEN,
  DEFAULT_EDGE_STROKE_WIDTH,
  applyEdgeStyle,
  mergeEdgeStyle,
  getSmartHandles,
  rerouteAllEdges,
} from './utils/edge.js';
export { getEdgeLineType, getEdgePath } from './utils/edgePath.js';

// ── Note block provenance (host-agnostic fingerprint) ─────────────────────
export {
  fingerprintMarkdownBlocks,
  parseNoteMarkdown,
  fingerprintMarkdownKeys,
  fingerprintMdastBlock,
  topLevelListItemMarkdown,
  type FingerprintedBlock,
} from './provenance/blockFingerprint.js';
export {
  emptyProvenance,
  isMarkdownProvenance,
  coerceProvenance,
  diffBlocks,
  stampAiEdit,
  computeAiNoteProvenance,
  shiftProvenance,
  dropBlockEntry,
  dismissDeletedBlock,
  acceptAll,
  findBlockEntry,
  findTombstonesAfter,
  type StampInput,
} from './provenance/noteProvenance.js';
export {
  pdfNoteId,
  pdfNoteIds,
  hasValidPdfNoteOwnership,
  includePdfNotes,
  hidePdfNotes,
  validPdfNoteLink,
} from './pdfNotes.js';
