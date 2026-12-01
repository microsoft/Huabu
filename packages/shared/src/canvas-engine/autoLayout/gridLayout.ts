// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * @file Frame `column` / `row` masonry layouts and the `grid`
 * row-aligned layout.
 *
 * Three deterministic pack algorithms. The first two share one shape
 * with the axis swapped:
 *
 *   • `column` — N **columns**, each child stacks top-to-bottom inside
 *                its column, left-aligned. Drop column = column under
 *                the cursor (persisted as `data.frameColumn`).
 *   • `row`    — N **rows**, mirror of column on the other axis
 *                (children stack left-to-right, top-aligned; persisted
 *                as `data.frameRow`).
 *
 * Both masonry modes enforce a "no empty track" invariant: as long as
 * the child count ≥ N, every track has at least one item. If a track
 * would be left empty (because a stored index accidentally collapsed
 * all children into a subset of tracks), one neighbour is pulled in.
 * The new assignment is written back to the axis-named field so
 * subsequent passes stay stable.
 *
 *   • `grid`   — N **columns** with persistent
 *                `(frameColumn, frameRow)` cells. Every member of a row
 *                shares one Y origin. See {@link applyGridLayout}.
 *
 * All three read intent off the children's geometry when there is no
 * persisted assignment to honour — see {@link bandChildrenByGeometry}.
 * That is the only thing standing between "switch the layout mode" and
 * "scatter the arrangement the user built".
 */
import {
  orderTrack,
  readTrackKey,
  trackKeyChanges,
  trackOrderRanks,
} from './layoutOrder.js';
import { EDGE_LABEL_MAX_INVERSE_SCALE } from '../../types/canvas/edge.js';
import {
  FRAME_GRID_DEFAULT_COUNT,
  FRAME_GRID_MAX_COUNT,
  FRAME_GRID_MIN_COUNT,
} from '../../types/canvas/node.js';
import {
  createAbsolutePositionGetter,
  indexById,
  type NestableNode,
} from '../container/tree.js';
import {
  FRAME_LAYOUT_CONFIG,
  frameResponsiveMetricsForSize,
  resolveFrameResponsiveLayout,
  type FrameResponsiveMetrics,
} from '../frame/design.js';
import { getFrameSizing } from '../frame/sizing.js';
import { getNodeSize } from '../utils/nodeSizes.js';

import type {
  FrameLayoutOrder,
  FrameLayoutDescription,
} from '../../types/api/frame-layout.js';
import type { FrameLayoutMode } from '../../types/canvas/node.js';
import type { Edge, Node, XYPosition } from '@xyflow/react';

// ── Spacing constants ─────────────────────────────────────────────────

const MIN_BAND_TOLERANCE = 8;

/**
 * Minimum half-width (flow units) of the "insert a new track between two
 * tracks" hit band. The literal inter-track gap is only a handful of
 * pixels, which is almost impossible to aim at,
 * so the between-tracks zone is widened to at least this much on each
 * side of the gap centre. Capped per call to a fraction of the
 * neighbouring tracks so narrow tracks stay selectable for `into-existing`.
 *
 * Axis-specific: columns are usually much wider than rows are tall, so a
 * generous 40px floor reads well between columns but would swallow the
 * top of a (shorter) row — making a cursor in a row's upper area target
 * the gap above it. Rows therefore use a smaller floor.
 */
const INSERT_BETWEEN_MIN_HALF_COLUMN = 40;
const INSERT_BETWEEN_MIN_HALF_ROW = 24;

/** Fraction of a neighbouring track the widened between-tracks band may
 *  reach into, so the track's centre always stays `into-existing`. */
const INSERT_BETWEEN_NEIGHBOUR_RATIO = 0.3;

/**
 * Half-width of the between-tracks insert band at the gap between two
 * adjacent tracks of size `prevExtent` / `nextExtent`. Widens the literal
 * `gap` to `minHalf` for an easy target, but never reaches past
 * {@link INSERT_BETWEEN_NEIGHBOUR_RATIO} of either neighbour.
 */
function insertBetweenHalfBand(
  gap: number,
  prevExtent: number,
  nextExtent: number,
  minHalf: number,
): number {
  const desired = Math.max(gap / 2, minHalf);
  // Cap the widened band at half the literal gap plus a bounded reach
  // into the *narrower* neighbour, so each track's centre always stays
  // `into-existing` while the between-tracks zone is still easy to hit.
  const maxReachIntoNeighbour =
    Math.min(prevExtent, nextExtent) * INSERT_BETWEEN_NEIGHBOUR_RATIO;
  const cap = gap / 2 + maxReachIntoNeighbour;
  return Math.min(desired, cap);
}

/**
 * Median of a numeric list (0 for an empty list). Used as a robust
 * basis for derived gap / padding so one oversized node doesn't blow
 * out the spacing across the frame.
 */
function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

// ── Public helpers ────────────────────────────────────────────────────

/**
 * Clamp a raw count value to the supported range. Falls back to
 * `FRAME_GRID_DEFAULT_COUNT` for non-integer / out-of-range inputs.
 */
export function clampGridCount(raw: number | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return FRAME_GRID_DEFAULT_COUNT;
  }
  const r = Math.round(raw);
  if (r < FRAME_GRID_MIN_COUNT) return FRAME_GRID_MIN_COUNT;
  if (r > FRAME_GRID_MAX_COUNT) return FRAME_GRID_MAX_COUNT;
  return r;
}

/**
 * Upper bound for a `grid` child's **row index**, as a function of the
 * frame's child count.
 *
 * This guards one specific input: `cells[].row`, which callers supply
 * as a raw index with no upper bound of its own. The solver allocates
 * one band per row index, so without a ceiling a single
 * `SET_FRAME_LAYOUT` carrying `row: 1e9` allocates a billion bands and
 * takes down whichever process runs the executor (a web tab, or the
 * headless server).
 *
 * It is deliberately NOT a track count and NOT clamped to the number of
 * children: callers may supply sparse row indices, so the solver must
 * safely represent the intervening bands. Twice the child count permits
 * one blank row between each pair of children while keeping allocation
 * O(children). Blank row indices are not identity-bearing and may be
 * compacted by a later structural drop.
 *
 * It does **not** apply to `gridRowCount`, which arrives already capped
 * at {@link FRAME_GRID_MAX_COUNT}; clamping that against a
 * child-count-derived ceiling would silently discard rows the user
 * explicitly asked for.
 */
export function gridRowCeiling(childCount: number): number {
  return Math.max(0, childCount) * 2;
}

/** Retain previously resolved collision rows without allowing repeated solves to grow the bound. */
function gridRowLimit(childCount: number): number {
  return gridRowCeiling(childCount) + Math.max(0, childCount - 1);
}

/**
 * Read the user-pinned minimum row count off a `grid` Frame. Absent
 * (or non-positive) means the row count follows the content.
 */
export function readFrameGridRowCount(
  node: { data?: unknown } | undefined,
): number {
  const raw = (node?.data as { gridRowCount?: number } | undefined)
    ?.gridRowCount;
  return typeof raw === 'number' && Number.isFinite(raw)
    ? Math.max(0, Math.round(raw))
    : 0;
}

/**
 * The structured layout modes, i.e. every `FrameLayoutMode` except
 * `free`. `column` and `grid` both count **columns** and both store
 * the column index in each child's `data.frameColumn`; `row` counts
 * rows and stores them in `data.frameRow`. The drag-time pickers
 * therefore treat `grid` exactly like `column` — only the solver
 * differs.
 */
export type FrameGridAxis = 'column' | 'row' | 'grid';

/**
 * Read the layout config persisted on a frame. Returns `null` for
 * non-frame nodes or frames in `free` mode (caller no-ops).
 *
 * `count` is `undefined` when the frame has no pinned track count.
 * That is the normal state right after a layout-mode switch: the
 * number of tracks is a property of the arrangement, so the solver
 * derives it from the children's geometry rather than inheriting a
 * stale value or falling back to a default that would flatten the
 * frame into a single track. Callers that need a concrete number
 * before the solver runs (the drag-time pickers) use
 * {@link resolveFrameTrackCount}.
 */
export function readFrameGridConfig(
  node: Node | undefined,
): { axis: FrameGridAxis; count: number | undefined } | null {
  if (!node || node.type !== 'frame') return null;
  const data = node.data as
    | { layoutMode?: FrameLayoutMode; gridCount?: number }
    | undefined;
  const mode = data?.layoutMode;
  if (mode !== 'column' && mode !== 'row' && mode !== 'grid') return null;
  return {
    axis: mode,
    count:
      typeof data?.gridCount === 'number' && Number.isFinite(data.gridCount)
        ? clampGridCount(data.gridCount)
        : undefined,
  };
}

// ── Internal helpers ──────────────────────────────────────────────────

interface ChildSlot {
  node: Node;
  width: number;
  height: number;
}

function isLocked(node: Node): boolean {
  return Boolean((node.data as Record<string, unknown> | undefined)?.locked);
}

function collectChildren(nodes: Node[], frameId: string): ChildSlot[] {
  const out: ChildSlot[] = [];
  for (const n of nodes) {
    if (n.parentId !== frameId) continue;
    const { width, height } = getNodeSize(n);
    out.push({ node: n, width: width || 0, height: height || 0 });
  }
  return out;
}

function clampInt(raw: number, lo: number, hi: number): number {
  if (raw < lo) return lo;
  if (raw > hi) return hi;
  return raw;
}

/** The axis a persisted cell index addresses. */
export type FrameAxis = 'column' | 'row';

type FrameCellData = {
  frameColumn?: number;
  frameRow?: number;
  /** @deprecated Pre-split single track index. */
  frameSlot?: number;
};

function finiteIndex(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw)
    ? Math.round(raw)
    : undefined;
}

/**
 * Read a child's index on the frame's **count axis** — the axis whose
 * track total `gridCount` sets: columns for `column` / `grid`, rows for
 * `row`.
 *
 * This is the one reader that honours the legacy `data.frameSlot`,
 * because that field only ever meant "which track on the count axis".
 * Falling back here is also what makes a `column` → `grid` switch carry
 * the column over untranslated. Nothing writes `frameSlot` any more, so
 * the fallback expires on its own as Frames relayout.
 */
export function readFrameTrack(
  node: { data?: unknown },
  axis: FrameAxis,
): number | undefined {
  const data = node.data as FrameCellData | undefined;
  const own = axis === 'column' ? data?.frameColumn : data?.frameRow;
  return finiteIndex(own) ?? finiteIndex(data?.frameSlot);
}

/**
 * Read a Grid child's row. Deliberately has **no** legacy fallback:
 * `grid` postdates `frameSlot`, so a `frameSlot` seen here always came
 * from a `column` / `row` frame and means a track on the other axis.
 * Reusing it as the row would deal every child onto the diagonal.
 */
export function readFrameGridRow(node: { data?: unknown }): number | undefined {
  return finiteIndex((node.data as FrameCellData | undefined)?.frameRow);
}

/**
 * Fraction of the median child extent within which two children are
 * read as sharing a band. Generous enough to absorb the few pixels of
 * slop in a hand-made arrangement, small enough that two genuinely
 * stacked children never merge.
 */
const BAND_TOLERANCE_RATIO = 0.5;

/**
 * Group children into visual bands along one axis: children whose
 * leading edges sit within a tolerance of each other share a band, and
 * bands are numbered in axis order (left→right for `column`, top→bottom
 * for `row`).
 *
 * This is how a structured Frame reads intent off a layout it did not
 * produce. A child with no persisted index has never been through the
 * solver — the Frame just switched out of `free`, or the child was
 * arranged by hand — so its on-screen position is the only statement of
 * intent that exists. Bucketing recovers the arrangement the user can
 * actually see; the alternatives (round-robin over track counts, or
 * ordering by node id) look plausible on an empty Frame and shuffle
 * every Frame the user already arranged.
 *
 * Bands are cut on the **leading edge** rather than on interval
 * overlap, and each band's reference edge is its first member rather
 * than a running maximum. Overlap with a running maximum chains: one
 * tall child swallows every later child that overlaps *it*, even when
 * those children are nowhere near each other, and a masonry column
 * whose first card is tall collapses the whole Frame into one band.
 * Anchoring to the first member also stops a long run of slightly
 * offset children from drifting into one enormous band.
 */
function bandChildrenByGeometry(
  children: ChildSlot[],
  axis: FrameAxis,
): { band: Map<string, number>; count: number } {
  const band = new Map<string, number>();
  if (children.length === 0) return { band, count: 0 };

  const startOf = (child: ChildSlot) =>
    axis === 'column' ? child.node.position.x : child.node.position.y;
  const extentOf = (child: ChildSlot) =>
    axis === 'column' ? child.width : child.height;

  const tolerance = Math.max(
    MIN_BAND_TOLERANCE,
    median(children.map(extentOf)) * BAND_TOLERANCE_RATIO,
  );

  const ordered = [...children].sort((a, b) => {
    const delta = startOf(a) - startOf(b);
    return delta !== 0 ? delta : a.node.id.localeCompare(b.node.id);
  });

  let index = -1;
  let bandStart = Number.NEGATIVE_INFINITY;
  for (const child of ordered) {
    const start = startOf(child);
    if (start - bandStart > tolerance) {
      index += 1;
      bandStart = start;
    }
    band.set(child.node.id, index);
  }
  return { band, count: index + 1 };
}

/**
 * Assign each child to a track index (0..count-1):
 *   1. Honour the stored count-axis index when present.
 *   2. Unassigned children are seeded from their current geometry
 *      (see {@link bandChildrenByGeometry}) when the frame has no
 *      persisted assignment to respect; otherwise they go into the
 *      track with the fewest items (ties → first such track).
 *   3. Resolve empty tracks per `emptyTrackPolicy`:
 *      - `'fill'`    — pull the nearest item from the busiest track into
 *        each empty one (the "no empty track" invariant). Used when the
 *        caller explicitly asked for N tracks (e.g. the count stepper)
 *        and wants the children spread to fill them.
 *      - `'compact'` — drop empty tracks instead, renumbering survivors
 *        to a contiguous range. Used for organic child changes (a
 *        deletion that empties a track, a drag that vacates one): the
 *        track simply disappears rather than being back-filled.
 *
 * Returns the assignment plus the **effective** track count, which is
 * `count` for `'fill'` and ≤ `count` for `'compact'`.
 *
 * `sortKey(child)` decides the natural ordering — Y for column mode,
 * X for row mode — used both for tie-breaking and "nearest" selection.
 */
function assignTrackSlots(
  children: ChildSlot[],
  count: number | undefined,
  sortKey: (c: ChildSlot) => number,
  emptyTrackPolicy: 'fill' | 'compact',
  trackAxis: FrameAxis,
  preserveInteriorTracks = false,
): { assignment: Map<string, number>; count: number } {
  // Geometry is consulted up front because it answers two questions at
  // once: how many tracks there are (when the caller pinned no count)
  // and which track each unplaced child belongs to. Both readings are
  // only valid while NOTHING is assigned yet — see the seeding note in
  // pass 2.
  const storedIndices = children
    .map((child) => readFrameTrack(child.node, trackAxis))
    .filter((index): index is number => index !== undefined);
  const seed =
    storedIndices.length === 0
      ? bandChildrenByGeometry(children, trackAxis)
      : null;
  const resolvedCount = clampGridCount(
    count ??
      seed?.count ??
      // Partially-assigned frame with no pinned count: span the stored
      // indices so none of them is clamped away.
      Math.max(...storedIndices, 0) + 1,
  );

  const ordered = [...children].sort((a, b) => sortKey(a) - sortKey(b));
  const buckets: string[][] = Array.from({ length: resolvedCount }, () => []);
  const assignment = new Map<string, number>();

  // Pass 1 — honour stored slots.
  const unassigned: ChildSlot[] = [];
  for (const child of ordered) {
    const raw = readFrameTrack(child.node, trackAxis);
    if (raw !== undefined) {
      const slot = clampInt(raw, 0, resolvedCount - 1);
      buckets[slot].push(child.node.id);
      assignment.set(child.node.id, slot);
    } else {
      unassigned.push(child);
    }
  }

  // Pass 2 — place leftovers.
  //
  // Geometry seeding applies only when NOTHING was pre-assigned, i.e.
  // the whole frame is entering a structured mode at once. That is the
  // case where the visual arrangement is the user's only expressed
  // intent and must survive. A frame that already has assigned children
  // is being topped up (a node arrived without going through the drag
  // picker), and there the least-full track remains the right answer —
  // a lone newcomer carries no band structure to read.
  //
  // Bands beyond `resolvedCount` collapse into the last track, which
  // only happens when the user pinned a count smaller than the number
  // of visual bands.
  if (seed) {
    for (const child of unassigned) {
      const slot = clampInt(
        seed.band.get(child.node.id) ?? 0,
        0,
        resolvedCount - 1,
      );
      buckets[slot].push(child.node.id);
      assignment.set(child.node.id, slot);
    }
  } else {
    for (const child of unassigned) {
      let target = 0;
      for (let i = 1; i < resolvedCount; i += 1) {
        if (buckets[i].length < buckets[target].length) target = i;
      }
      buckets[target].push(child.node.id);
      assignment.set(child.node.id, target);
    }
  }

  // Pass 3 — resolve empty tracks (fill vs. compact).
  if (emptyTrackPolicy === 'fill') {
    rebalanceEmptyTracks(buckets, resolvedCount, assignment);
    return { assignment, count: resolvedCount };
  }
  const compactCount = compactEmptyTracks(
    buckets,
    assignment,
    preserveInteriorTracks,
  );
  return { assignment, count: compactCount };
}

/** Pull one item from the nearest busy track into any empty track. */
function rebalanceEmptyTracks(
  buckets: string[][],
  count: number,
  assignment: Map<string, number>,
): void {
  const total = buckets.reduce((s, b) => s + b.length, 0);
  if (total < count) return; // impossible to fill every track.

  let safety = total * count + 10;
  while (safety-- > 0) {
    const emptyIdx = buckets.findIndex((b) => b.length === 0);
    if (emptyIdx === -1) return;

    // Nearest track with ≥ 2 items.
    let src = -1;
    let bestDist = Number.POSITIVE_INFINITY;
    for (let i = 0; i < count; i += 1) {
      if (buckets[i].length < 2) continue;
      const dist = Math.abs(i - emptyIdx);
      if (dist < bestDist) {
        bestDist = dist;
        src = i;
      }
    }
    if (src === -1) return;

    // Move the *last* item — keeps remaining items in their original
    // order while still satisfying the invariant.
    const moved = buckets[src].pop();
    if (!moved) return;
    buckets[emptyIdx].push(moved);
    assignment.set(moved, emptyIdx);
  }
}

/**
 * Drop empty tracks and renumber survivors, optionally retaining interior
 * blanks so Grid cell offsets survive ordinary relayout.
 * Rewrites `assignment` in place and returns the resulting track
 * count `M` (≥ 1 whenever there is at least one item).
 */
function compactEmptyTracks(
  buckets: string[][],
  assignment: Map<string, number>,
  preserveInteriorTracks = false,
): number {
  const remap = new Map<number, number>();
  let next = 0;
  const first = buckets.findIndex((bucket) => bucket.length > 0);
  let last = buckets.length - 1;
  while (last >= 0 && buckets[last].length === 0) last--;
  for (let i = 0; i < buckets.length; i += 1) {
    if (
      buckets[i].length === 0 &&
      !(preserveInteriorTracks && i > first && i < last)
    )
      continue;
    remap.set(i, next);
    next += 1;
  }
  // No empty track in range — identity, nothing to renumber.
  if (next === buckets.length) return buckets.length;
  for (const [id, slot] of assignment) {
    const mapped = remap.get(slot);
    if (mapped !== undefined && mapped !== slot) assignment.set(id, mapped);
  }
  return Math.max(next, 1);
}

// ── Result types ──────────────────────────────────────────────────────

/**
 * Pure-compute output of {@link applyColumnLayout} / {@link applyRowLayout}:
 * the new positions for each child, the resulting frame size, and the
 * track assignment that should be persisted on each child's axis-named
 * cell field (`data.frameColumn` for `column` / `grid`,
 * `data.frameRow` for `row`). Callers translate this into commands
 * (`SET_NODE_GEOMETRY`, `MERGE_NODE_DATA`).
 *
 * `null` is returned by the wrapper functions when the frame is missing,
 * locked, or has no children.
 */
export interface FrameGridLayoutResult {
  layoutOrder?: FrameLayoutOrder;
  childPositions: Map<string, XYPosition>;
  slotAssignments: Map<string, number>;
  /** Grid-only row assignments persisted as `data.frameRow`. */
  rowAssignments?: Map<string, number>;
  /**
   * Frame-local column geometry (`column` and `grid` modes), in slot
   * order. Exposed so a drag preview can draw the frame's actual track
   * structure rather than leaving the user to infer it from wherever
   * the reflowed peers happen to land.
   */
  columnTracks?: Array<{ left: number; width: number }>;
  /**
   * Frame-local row geometry, in row order. `grid` reports its stable
   * persistent rows (including currently empty ones); `row` reports its
   * masonry tracks. Absent for `column`, which has no row structure.
   */
  rowTracks?: Array<{ top: number; height: number }>;
  frameSize: { width: number; height: number };
  gutters: StructuredGutterPlan[];
  /**
   * The track count the layout actually resolved to. Equals the
   * requested `count` under the `'fill'` policy; may be smaller under
   * `'compact'` when empty tracks were dropped. Callers persist this as
   * the frame's `gridCount`.
   */
  effectiveCount: number;
}

/**
 * One inter-track gutter's resolved size.
 *
 * `baseSize` is the content-derived gap, `requiredSize` the widest
 * demand any crossing edge placed on it, and `finalSize` what the
 * layout actually used — the three differ only when an edge label
 * needs more room than the gap provides, or when a resize gesture
 * froze the gutter.
 */
export interface StructuredGutterPlan {
  axis: 'x' | 'y';
  index: number;
  baseSize: number;
  requiredSize: number;
  finalSize: number;
}

export interface StructuredLayoutOptions {
  /** Pointer placement only: these members re-enter the stored order at their live coordinates. */
  masonryMovedNodeIds?: ReadonlySet<string>;
  /** Moved members that enter a track as one contiguous block rather than one by one. */
  masonryBlockNodeIds?: ReadonlySet<string>;
  /** The block member the others land with: the grabbed node of a drag. */
  masonryBlockAnchorId?: string;
  edges?: readonly Edge[];
  /** Insets shared by the resize inverse and its forward layout. */
  responsiveMetrics?: FrameResponsiveMetrics;
  frozenGutters?: {
    x?: readonly number[];
    y?: readonly number[];
  };
}

export type StructuredGutterSizes = NonNullable<
  StructuredLayoutOptions['frozenGutters']
>;

const EDGE_GUTTER_CLEARANCE = 16;
const EDGE_LABEL_GUTTER_CLEARANCE = 32;
const EDGE_LABEL_WRAP_CAP = 120;
const EDGE_LABEL_CHAR_WIDTH = 6;
const EDGE_LABEL_HORIZONTAL_INSET = 14;
const EDGE_LABEL_LINE_HEIGHT = 14;
const EDGE_LABEL_VERTICAL_INSET = 6;

function estimateEdgeLabelExtent(label: string, axis: 'x' | 'y'): number {
  const explicitLines = label.split('\n');
  const contentCap = EDGE_LABEL_WRAP_CAP - EDGE_LABEL_HORIZONTAL_INSET;
  const maxCharsPerLine = Math.max(
    1,
    Math.floor(contentCap / EDGE_LABEL_CHAR_WIDTH),
  );
  const visualLineCount = explicitLines.reduce(
    (sum, line) => sum + Math.max(1, Math.ceil(line.length / maxCharsPerLine)),
    0,
  );
  if (axis === 'y') {
    return (
      Math.min(3, visualLineCount) * EDGE_LABEL_LINE_HEIGHT +
      EDGE_LABEL_VERTICAL_INSET
    );
  }
  // Reduce rather than `Math.max(...lines)`: edge labels carry no
  // length limit, and spreading a few hundred thousand elements into a
  // call overflows the stack.
  const longestLine = explicitLines.reduce(
    (longest, line) => Math.max(longest, line.length),
    0,
  );
  return Math.min(
    EDGE_LABEL_WRAP_CAP,
    longestLine * EDGE_LABEL_CHAR_WIDTH + EDGE_LABEL_HORIZONTAL_INSET,
  );
}

function planAxisGutters(
  axis: 'x' | 'y',
  count: number,
  baseSize: number,
  slotByNodeId: ReadonlyMap<string, number>,
  edges: readonly Edge[] | undefined,
  frozenSizes: readonly number[] | undefined,
): StructuredGutterPlan[] {
  const plans = Array.from({ length: Math.max(0, count - 1) }, (_, index) => ({
    axis,
    index,
    baseSize,
    requiredSize: baseSize,
    finalSize: Math.max(baseSize, frozenSizes?.[index] ?? baseSize),
  }));
  if (!edges) return plans;

  for (const edge of edges) {
    const sourceSlot = slotByNodeId.get(edge.source);
    const targetSlot = slotByNodeId.get(edge.target);
    if (
      sourceSlot === undefined ||
      targetSlot === undefined ||
      sourceSlot === targetSlot
    ) {
      continue;
    }
    const label = (
      edge.data as { edgeStyle?: { label?: string } } | undefined
    )?.edgeStyle?.label?.trim();
    const labelExtent = label ? estimateEdgeLabelExtent(label, axis) : 0;
    const requiredSize = Math.max(
      24,
      labelExtent > 0
        ? (labelExtent + EDGE_LABEL_GUTTER_CLEARANCE) *
            EDGE_LABEL_MAX_INVERSE_SCALE
        : EDGE_GUTTER_CLEARANCE,
    );
    const first = Math.min(sourceSlot, targetSlot);
    const last = Math.max(sourceSlot, targetSlot);
    for (let index = first; index < last; index += 1) {
      const plan = plans[index];
      if (!plan) continue;
      plan.requiredSize = Math.max(plan.requiredSize, requiredSize);
      if (frozenSizes?.[index] === undefined) {
        plan.finalSize = Math.max(plan.baseSize, plan.requiredSize);
      }
    }
  }
  return plans;
}

// ── Column masonry ────────────────────────────────────────────────────

function resolveStructuredMetrics(
  frame: Node,
  layout: (metrics: FrameResponsiveMetrics) => FrameGridLayoutResult | null,
  options: StructuredLayoutOptions,
): FrameGridLayoutResult {
  const solve = (metrics: FrameResponsiveMetrics) => {
    const result = layout(metrics);
    if (!result)
      throw new Error('Expected layout for a validated nonempty Frame');
    return result;
  };
  if (options.responsiveMetrics) return solve(options.responsiveMetrics);
  if (getFrameSizing(frame) === 'manual') {
    const size = getNodeSize(frame);
    return solve(frameResponsiveMetricsForSize(size.width, size.height));
  }
  return resolveFrameResponsiveLayout(solve);
}

/**
 * N-column layout. Children stack top-to-bottom inside their column,
 * left-aligned.
 *
 * Everything is **content-driven** — there is no pinned container size. Each
 * column's width is the widest child in that column (empty columns are width 0
 * and collapse). Item gaps, track gaps and outer padding use separate fixed
 * Frame-owned tokens.
 *
 * Resizing the frame is handled upstream by scaling every child's
 * stored size per-axis (sx, sy); this solver then re-packs them so the
 * content-driven frame size tracks the user's drag on each axis
 * independently.
 */
export function applyColumnLayout(
  nodes: Node[],
  frameId: string,
  count: number | undefined,
  emptyTrackPolicy: 'fill' | 'compact' = 'compact',
  options: StructuredLayoutOptions = {},
  responsiveMetricsOverride?: FrameResponsiveMetrics,
): FrameGridLayoutResult | null {
  const frame = nodes.find((n) => n.id === frameId);
  if (!frame || frame.type !== 'frame' || isLocked(frame)) return null;

  const orderRanks = masonryOrderRanks(nodes, frameId, 'column', options);
  const children = orderTrack(
    collectChildren(nodes, frameId),
    (item) => item.node.id,
    (item) => item.node.position.y,
    orderRanks,
  );
  if (children.length === 0) return null;

  if (!responsiveMetricsOverride) {
    return resolveStructuredMetrics(
      frame,
      (metrics) =>
        applyColumnLayout(
          nodes,
          frameId,
          count,
          emptyTrackPolicy,
          options,
          metrics,
        ),
      options,
    );
  }

  const { assignment, count: effectiveCols } = assignTrackSlots(
    children,
    count,
    (c) => c.node.position.y,
    emptyTrackPolicy,
    'column',
  );

  const colItems: ChildSlot[][] = Array.from(
    { length: effectiveCols },
    () => [],
  );
  for (const child of children) {
    const slot = assignment.get(child.node.id) ?? 0;
    colItems[slot].push(child);
  }
  for (let i = 0; i < colItems.length; i++) {
    colItems[i] = orderTrack(
      colItems[i],
      (item) => item.node.id,
      (item) => item.node.position.y,
      orderRanks,
      options.masonryBlockNodeIds,
      options.masonryBlockAnchorId,
    );
  }

  // Each column's width = widest child in it (0 = empty → collapses).
  const colWidth = colItems.map((items) =>
    items.length === 0 ? 0 : Math.max(...items.map((i) => i.width)),
  );

  // Separate item rhythm from track separation and outer padding.
  const frameSize = getNodeSize(frame);
  const responsiveMetrics =
    responsiveMetricsOverride ??
    frameResponsiveMetricsForSize(frameSize.width, frameSize.height);
  const padX = responsiveMetrics.contentSpacing;
  const padY = responsiveMetrics.contentSpacing;
  const interGapX = FRAME_LAYOUT_CONFIG.trackGap;
  const intraGapY = FRAME_LAYOUT_CONFIG.nodeGap;
  const gutters = planAxisGutters(
    'x',
    effectiveCols,
    interGapX,
    assignment,
    options.edges,
    options.frozenGutters?.x,
  );

  // Cumulative left edge of each column.
  const colOriginX = new Array<number>(effectiveCols).fill(padX);
  for (let c = 1; c < effectiveCols; c += 1) {
    colOriginX[c] =
      colOriginX[c - 1] +
      (colWidth[c - 1] > 0
        ? colWidth[c - 1] + (gutters[c - 1]?.finalSize ?? interGapX)
        : 0);
  }

  const lastCol = effectiveCols - 1;
  const contentRight =
    effectiveCols > 0 ? colOriginX[lastCol] + colWidth[lastCol] : padX;
  const width = contentRight + padX;
  const contentHeight = Math.max(
    0,
    ...colItems.map((items) =>
      items.reduce(
        (total, item, index) =>
          total + item.height + (index > 0 ? intraGapY : 0),
        0,
      ),
    ),
  );
  const topInset = responsiveMetrics.headerInset;
  const positions = new Map<string, XYPosition>();
  for (let c = 0; c < effectiveCols; c += 1) {
    let y = topInset;
    for (const item of colItems[c]) {
      positions.set(item.node.id, { x: colOriginX[c], y });
      y += item.height + intraGapY;
    }
  }

  const height = topInset + contentHeight + padY;

  const result: FrameGridLayoutResult = {
    childPositions: positions,
    slotAssignments: assignment,
    layoutOrder: colItems.map((items) => items.map((item) => item.node.id)),
    columnTracks: colOriginX.map((left, c) => ({
      left,
      width: colWidth[c],
    })),
    frameSize: { width, height },
    gutters,
    effectiveCount: effectiveCols,
  };
  return result;
}

// ── Row masonry (mirror) ──────────────────────────────────────────────

/**
 * N-row layout. Children stack left-to-right inside their row,
 * top-aligned. Mirror of {@link applyColumnLayout} on the opposite
 * axis: content-driven row heights (tallest child per row), with the shared
 * Frame-owned spacing token between items and around the non-header edges.
 */
export function applyRowLayout(
  nodes: Node[],
  frameId: string,
  count: number | undefined,
  emptyTrackPolicy: 'fill' | 'compact' = 'compact',
  options: StructuredLayoutOptions = {},
  responsiveMetricsOverride?: FrameResponsiveMetrics,
): FrameGridLayoutResult | null {
  const frame = nodes.find((n) => n.id === frameId);
  if (!frame || frame.type !== 'frame' || isLocked(frame)) return null;

  const orderRanks = masonryOrderRanks(nodes, frameId, 'row', options);
  const children = orderTrack(
    collectChildren(nodes, frameId),
    (item) => item.node.id,
    (item) => item.node.position.x,
    orderRanks,
  );
  if (children.length === 0) return null;

  if (!responsiveMetricsOverride) {
    return resolveStructuredMetrics(
      frame,
      (metrics) =>
        applyRowLayout(
          nodes,
          frameId,
          count,
          emptyTrackPolicy,
          options,
          metrics,
        ),
      options,
    );
  }

  const { assignment, count: effectiveRows } = assignTrackSlots(
    children,
    count,
    (c) => c.node.position.x,
    emptyTrackPolicy,
    'row',
  );

  const rowItems: ChildSlot[][] = Array.from(
    { length: effectiveRows },
    () => [],
  );
  for (const child of children) {
    const slot = assignment.get(child.node.id) ?? 0;
    rowItems[slot].push(child);
  }
  for (let i = 0; i < rowItems.length; i++) {
    rowItems[i] = orderTrack(
      rowItems[i],
      (item) => item.node.id,
      (item) => item.node.position.x,
      orderRanks,
      options.masonryBlockNodeIds,
      options.masonryBlockAnchorId,
    );
  }

  const rowHeight = rowItems.map((items) =>
    items.length === 0 ? 0 : Math.max(...items.map((i) => i.height)),
  );

  // Row masonry mirrors the column layout's spacing.
  const frameSize = getNodeSize(frame);
  const responsiveMetrics =
    responsiveMetricsOverride ??
    frameResponsiveMetricsForSize(frameSize.width, frameSize.height);
  const padX = responsiveMetrics.contentSpacing;
  const padY = responsiveMetrics.contentSpacing;
  const interGapY = FRAME_LAYOUT_CONFIG.trackGap;
  const intraGapX = FRAME_LAYOUT_CONFIG.nodeGap;
  const gutters = planAxisGutters(
    'y',
    effectiveRows,
    interGapY,
    assignment,
    options.edges,
    options.frozenGutters?.y,
  );

  const contentWidth = Math.max(
    0,
    ...rowItems.map((items) =>
      items.reduce(
        (total, item, index) =>
          total + item.width + (index > 0 ? intraGapX : 0),
        0,
      ),
    ),
  );
  const width = contentWidth + padX * 2;
  let contentHeight = 0;
  for (let r = 0; r < effectiveRows; r += 1) {
    if (r > 0 && rowHeight[r - 1] > 0) {
      contentHeight += gutters[r - 1]?.finalSize ?? interGapY;
    }
    contentHeight += rowHeight[r];
  }
  const topInset = responsiveMetrics.headerInset;
  const rowOriginY = new Array<number>(effectiveRows).fill(topInset);
  for (let r = 1; r < effectiveRows; r += 1) {
    rowOriginY[r] =
      rowOriginY[r - 1] +
      (rowHeight[r - 1] > 0
        ? rowHeight[r - 1] + (gutters[r - 1]?.finalSize ?? interGapY)
        : 0);
  }
  const positions = new Map<string, XYPosition>();
  for (let r = 0; r < effectiveRows; r += 1) {
    let x = padX;
    for (const item of rowItems[r]) {
      positions.set(item.node.id, { x, y: rowOriginY[r] });
      x += item.width + intraGapX;
    }
  }

  const height = topInset + contentHeight + padY;

  const result: FrameGridLayoutResult = {
    childPositions: positions,
    slotAssignments: assignment,
    layoutOrder: rowItems.map((items) => items.map((item) => item.node.id)),
    rowTracks: rowOriginY.map((top, r) => ({ top, height: rowHeight[r] })),
    frameSize: { width, height },
    gutters,
    effectiveCount: effectiveRows,
  };
  return result;
}

// ── Row-aligned grid ──────────────────────────────────────────────────

/**
 * Resolve persistent Grid rows while enforcing one child per cell.
 *
 * A frame with no persisted rows at all is entering `grid` for the
 * first time, and its rows are seeded from the children's current
 * vertical bands — **globally, across columns**. That global scope is
 * the whole point: two children sitting side by side must stay side by
 * side, and seeding per column (or by node id) is exactly what breaks
 * the correspondence `grid` exists to express. Once seeded, rows are
 * persistent, so later drags move one child instead of reshuffling
 * every row against the rendered geometry.
 *
 * Row indices retain the bounded collision reserve above {@link gridRowCeiling}. Sparse indices are
 * accepted as input, but the band array is allocated per row index, so an
 * unclamped index turns a single command into an unbounded allocation.
 * Blank rows remain addressable while present but have no stable identity
 * across structural compaction.
 */
function assignGridRows(
  children: ChildSlot[],
  columnOf: (child: ChildSlot) => number,
  minRows = 0,
): { bands: ChildSlot[][]; assignment: Map<string, number> } {
  const hasPersistedRow = children.some(
    (child) => readFrameGridRow(child.node) !== undefined,
  );
  const seeded = hasPersistedRow
    ? null
    : bandChildrenByGeometry(children, 'row').band;

  const limit = gridRowLimit(children.length);
  const requestedRow = (child: ChildSlot) =>
    readFrameGridRow(child.node) ?? seeded?.get(child.node.id) ?? 0;
  let ceiling = gridRowCeiling(children.length);
  for (const child of children) {
    const row = requestedRow(child);
    if (row <= limit) ceiling = Math.max(ceiling, row);
  }
  const rowOf = (child: ChildSlot) => clampInt(requestedRow(child), 0, ceiling);
  const ordered = [...children].sort(
    (a, b) =>
      requestedRow(a) - requestedRow(b) ||
      a.node.position.y - b.node.position.y ||
      a.node.id.localeCompare(b.node.id),
  );

  const assignment = new Map<string, number>();
  const occupied = new Set<string>();
  for (const child of ordered) {
    const column = columnOf(child);
    let row = rowOf(child);
    // At the hard bound, fill an earlier vacancy instead of growing on every solve.
    while (occupied.has(`${row}:${column}`)) row = (row + 1) % (limit + 1);
    occupied.add(`${row}:${column}`);
    assignment.set(child.node.id, row);
  }

  // Both requested rows and collision resolution stay within the same O(children) bound.
  let maxRow = 0;
  for (const row of assignment.values()) {
    if (row > maxRow) maxRow = row;
  }
  // `minRows` only ever adds bands: the content decides how many rows
  // are *needed*, and a floor below that cannot be honoured. It is
  // capped by FRAME_GRID_MAX_COUNT rather than by `ceiling`, which
  // guards untrusted row indices and would otherwise shrink a floor the
  // user explicitly asked for (a one-child frame has a ceiling of 2, so
  // "12 rows" would silently become 3).
  const bandCount = Math.max(
    maxRow + 1,
    clampInt(minRows, 0, FRAME_GRID_MAX_COUNT),
  );
  const bands: ChildSlot[][] = Array.from({ length: bandCount }, () => []);
  for (const child of children) {
    const row = assignment.get(child.node.id) ?? 0;
    bands[row].push(child);
  }

  return { bands, assignment };
}

/**
 * N-column layout with **aligned rows**.
 *
 * Columns behave exactly like {@link applyColumnLayout} — same
 * `frameColumn` assignment, same content-driven column widths, and the same
 * Frame-owned spacing token, so the drag-time column pickers and resize gesture
 * are reused verbatim. The difference is the Y
 * axis: instead of each column stacking independently from the top,
 * children are grouped by persistent `data.frameRow` and
 * every member of a row is centred on that row's mid-line, with
 * the row's height set by its tallest member.
 *
 * The point of the mode is **correspondence across columns**: items
 * meant to line up are placed side by side, and a column with no
 * member in a row simply leaves that cell blank rather than pulling
 * its next item up. Row membership is persistent and independent of
 * rendered geometry once assigned; the first pass over a frame that
 * has none seeds it from the children's vertical bands, so entering
 * the mode preserves what the user already lined up.
 *
 * Frame sizing stays content-driven with fixed column and row gaps.
 */
export function applyGridLayout(
  nodes: Node[],
  frameId: string,
  count: number | undefined,
  emptyTrackPolicy: 'fill' | 'compact' = 'compact',
  options: StructuredLayoutOptions = {},
  responsiveMetricsOverride?: FrameResponsiveMetrics,
): FrameGridLayoutResult | null {
  const frame = nodes.find((n) => n.id === frameId);
  if (!frame || frame.type !== 'frame' || isLocked(frame)) return null;

  const children = collectChildren(nodes, frameId);
  if (children.length === 0) return null;

  if (!responsiveMetricsOverride) {
    return resolveStructuredMetrics(
      frame,
      (metrics) =>
        applyGridLayout(
          nodes,
          frameId,
          count,
          emptyTrackPolicy,
          options,
          metrics,
        ),
      options,
    );
  }

  const { assignment, count: effectiveCols } = assignTrackSlots(
    children,
    count,
    (c) => c.node.position.y,
    emptyTrackPolicy,
    'column',
    true,
  );
  const columnOf = (child: ChildSlot) => assignment.get(child.node.id) ?? 0;

  // Column widths span the whole frame (max over every band) — that is
  // what makes the vertical edges read as columns.
  const colWidth = new Array<number>(effectiveCols).fill(0);
  for (const child of children) {
    const c = columnOf(child);
    if (child.width > colWidth[c]) colWidth[c] = child.width;
  }
  const widthMedian = median(children.map((child) => child.width));
  for (let column = 0; column < effectiveCols; column++) {
    if (colWidth[column] === 0) colWidth[column] = widthMedian;
  }

  const heightMedian = median(children.map((c) => c.height));
  const frameSize = getNodeSize(frame);
  const responsiveMetrics =
    responsiveMetricsOverride ??
    frameResponsiveMetricsForSize(frameSize.width, frameSize.height);
  const padX = responsiveMetrics.contentSpacing;
  const padY = responsiveMetrics.contentSpacing;
  const interGapX = FRAME_LAYOUT_CONFIG.trackGap;
  const interGapY = FRAME_LAYOUT_CONFIG.nodeGap;
  const xGutters = planAxisGutters(
    'x',
    effectiveCols,
    interGapX,
    assignment,
    options.edges,
    options.frozenGutters?.x,
  );

  const colOriginX = new Array<number>(effectiveCols).fill(padX);
  for (let c = 1; c < effectiveCols; c += 1) {
    colOriginX[c] =
      colOriginX[c - 1] +
      (colWidth[c - 1] > 0
        ? colWidth[c - 1] + (xGutters[c - 1]?.finalSize ?? interGapX)
        : 0);
  }

  const { bands, assignment: rowAssignments } = assignGridRows(
    children,
    columnOf,
    readFrameGridRowCount(frame),
  );
  const bandByNodeId = new Map<string, number>();
  for (let bandIndex = 0; bandIndex < bands.length; bandIndex += 1) {
    for (const child of bands[bandIndex]) {
      bandByNodeId.set(child.node.id, bandIndex);
    }
  }
  const yEdges = options.edges?.filter((edge) => {
    const sourceColumn = assignment.get(edge.source);
    const targetColumn = assignment.get(edge.target);
    return sourceColumn !== undefined && sourceColumn === targetColumn;
  });
  const yGutters = planAxisGutters(
    'y',
    bands.length,
    interGapY,
    bandByNodeId,
    yEdges,
    options.frozenGutters?.y,
  );

  const lastCol = effectiveCols - 1;
  const contentRight =
    effectiveCols > 0 ? colOriginX[lastCol] + colWidth[lastCol] : padX;
  const width = contentRight + padX;
  const bandHeights = bands.map((band) =>
    band.length > 0
      ? Math.max(...band.map((child) => child.height))
      : heightMedian,
  );
  const contentHeight = bandHeights.reduce(
    (total, bandHeight, index) =>
      total +
      bandHeight +
      (index < bandHeights.length - 1
        ? (yGutters[index]?.finalSize ?? interGapY)
        : 0),
    0,
  );
  const topInset = responsiveMetrics.headerInset;
  const positions = new Map<string, XYPosition>();
  const rowTracks: Array<{ top: number; height: number }> = [];
  let y = topInset;
  for (let bandIndex = 0; bandIndex < bands.length; bandIndex += 1) {
    const band = bands[bandIndex];
    const bandHeight = bandHeights[bandIndex];
    rowTracks.push({ top: y, height: bandHeight });
    for (const item of band) {
      // Centred within the band, not top-aligned: a row is a statement
      // of correspondence, and unequal heights read as level only when
      // they share a mid-line.
      positions.set(item.node.id, {
        x: colOriginX[columnOf(item)],
        y: y + (bandHeight - item.height) / 2,
      });
    }
    y += bandHeight + (yGutters[bandIndex]?.finalSize ?? interGapY);
  }
  const result: FrameGridLayoutResult = {
    childPositions: positions,
    slotAssignments: assignment,
    rowAssignments,
    columnTracks: colOriginX.map((left, c) => ({
      left,
      width: colWidth[c],
    })),
    rowTracks,
    frameSize: { width, height: topInset + contentHeight + padY },
    gutters: [...xGutters, ...yGutters],
    effectiveCount: effectiveCols,
  };
  return result;
}

/**
 * Resolve a concrete track count for a structured Frame.
 *
 * The solvers accept an absent count and derive it from geometry, but
 * the drag-time pickers need a number before any layout runs. By then
 * the Frame has been through the solver at least once, so the stored
 * count is normally present; deriving from geometry is the fallback
 * for the first gesture after a mode switch.
 */
export function resolveFrameTrackCount(nodes: Node[], frameId: string): number {
  const frame = nodes.find((node) => node.id === frameId);
  const config = readFrameGridConfig(frame);
  if (!config) return FRAME_GRID_DEFAULT_COUNT;
  if (config.count !== undefined) return config.count;
  const trackAxis: FrameAxis = config.axis === 'row' ? 'row' : 'column';
  const children = collectChildren(nodes, frameId);
  const stored = children
    .map((child) => readFrameTrack(child.node, trackAxis))
    .filter((index): index is number => index !== undefined);
  return clampGridCount(
    stored.length > 0
      ? Math.max(...stored) + 1
      : bandChildrenByGeometry(children, trackAxis).count,
  );
}

/**
 * Plan a fresh row-major cell assignment for a `grid` Frame asked to
 * hold a specific number of columns.
 *
 * Naming a column count is a re-flow instruction, and a grid cannot
 * honour it by keeping its row bands: three children that shared a row
 * cannot stay level once there are only two columns, so preserving the
 * bands just collides them and bumps the losers downward — a tidy 3x2
 * degrades into a ragged `AB | CD | E | F`. Re-flowing in reading order
 * (left-to-right within a row band, top-to-bottom between bands) is
 * what the user means by "make it N columns", and it keeps the result
 * an actual grid.
 *
 * Reading order comes from the children's current geometry, so the
 * re-flow follows what is on screen rather than array order.
 */
export function planGridReflow(
  nodes: Node[],
  frameId: string,
  count: number,
): Map<string, { column: number; row: number }> {
  const columns = clampGridCount(count);
  const children = collectChildren(nodes, frameId);
  const ordered = [...children].sort(
    (a, b) =>
      a.node.position.y - b.node.position.y ||
      a.node.position.x - b.node.position.x ||
      a.node.id.localeCompare(b.node.id),
  );

  const plan = new Map<string, { column: number; row: number }>();
  ordered.forEach((child, index) => {
    plan.set(child.node.id, {
      column: index % columns,
      row: Math.floor(index / columns),
    });
  });
  return plan;
}

/** Resolve one structured Frame through its configured canonical solver. */
export function solveStructuredFrameLayout(
  nodes: Node[],
  frameId: string,
  emptyTrackPolicy: 'fill' | 'compact' = 'compact',
  options: StructuredLayoutOptions = {},
): FrameGridLayoutResult | null {
  const frame = nodes.find((node) => node.id === frameId);
  const config = readFrameGridConfig(frame);
  if (!config) return null;
  return config.axis === 'column'
    ? applyColumnLayout(nodes, frameId, config.count, emptyTrackPolicy, options)
    : config.axis === 'row'
      ? applyRowLayout(nodes, frameId, config.count, emptyTrackPolicy, options)
      : applyGridLayout(
          nodes,
          frameId,
          config.count,
          emptyTrackPolicy,
          options,
        );
}

/** Compute the current edge-aware gutter plan without mutating canvas data. */
export function getStructuredFrameGutterPlan(
  nodes: Node[],
  edges: readonly Edge[],
  frameId: string,
): StructuredGutterPlan[] {
  const result = solveStructuredFrameLayout(nodes, frameId, 'compact', {
    edges,
  });
  return result?.gutters ?? [];
}

// ── Drag-time slot pickers ────────────────────────────────────────────

/**
 * Result of mapping a drop point inside a structured frame to a target
 * track.
 *
 *  - `into-existing` — drop into an existing track at `slot` (range
 *    `[0, count - 1]`). Only the dragged child's cell changes;
 *    siblings stay put.
 *  - `insert-new`    — create a brand-new track at `slot` (range
 *    `[0, count]`; `count` means append at the end). Every existing
 *    child at or past `slot` must be shifted by +1 by the
 *    caller, the dragged child takes `slot`, and the frame's
 *    `gridCount` becomes `count + 1`.
 *
 * Callers are free to "demote" an `insert-new` result to an
 * `into-existing` one when the gesture context disallows growing the
 * grid (e.g. a multi-drag where only one cursor point exists for
 * several children).
 */
export type StructuredDropTarget =
  | { kind: 'into-existing'; slot: number }
  | { kind: 'insert-new'; slot: number };

/** One solved track's extent along the axis being classified. */
interface TrackBand {
  start: number;
  extent: number;
}

/**
 * Project one axis of a solved layout into classifiable bands.
 *
 * Reading them off the solver rather than re-deriving them is what
 * keeps the drop decision aligned with what is on screen: a track's
 * position depends on its members *and* on gutters widened for edge
 * labels, and the mirror the pickers used to keep modelled only the
 * first — so a frame with a labelled edge aimed its insert bands at
 * gaps that were no longer there.
 */
function axisBands(
  layout: FrameGridLayoutResult | null | undefined,
  axis: 'x' | 'y',
): TrackBand[] {
  if (!layout) return [];
  return axis === 'x'
    ? (layout.columnTracks ?? []).map((track) => ({
        start: track.left,
        extent: track.width,
      }))
    : (layout.rowTracks ?? []).map((track) => ({
        start: track.top,
        extent: track.height,
      }));
}

/**
 * Classify a frame-local coordinate against one axis' solved tracks.
 * Every structured mode routes through here, so all of them answer
 * "which track, or a new one where?" the same way:
 *
 *  1. Before the first track or past the last one → `insert-new` at
 *     that end. Anything outside the content reads as "make room
 *     here", including the slack of a manually-sized frame.
 *  2. Inside the widened band around a gutter → `insert-new` between
 *     the two tracks. The literal gutter is a handful of pixels, so it
 *     is grown by {@link insertBetweenHalfBand} — never far enough to
 *     reach either track's centre.
 *  3. Otherwise → `into-existing` at the nearest track centre.
 *
 * Empty tracks need no special case: the masonry modes compact them
 * away before this runs, while a `grid` blank row remains an addressable
 * drop target for as long as the solved layout contains it. It is not
 * interpreted as a request to wedge in another row.
 */
function pickAxisDropTarget(
  layout: FrameGridLayoutResult | null | undefined,
  axis: 'x' | 'y',
  coord: number,
): StructuredDropTarget {
  const bands = axisBands(layout, axis);
  if (bands.length === 0) return { kind: 'into-existing', slot: 0 };

  const minHalf =
    axis === 'x' ? INSERT_BETWEEN_MIN_HALF_COLUMN : INSERT_BETWEEN_MIN_HALF_ROW;
  const first = bands[0];
  const last = bands[bands.length - 1];
  if (coord < first.start) return { kind: 'insert-new', slot: 0 };
  if (coord > last.start + last.extent) {
    return { kind: 'insert-new', slot: bands.length };
  }

  for (let i = 0; i < bands.length - 1; i += 1) {
    const end = bands[i].start + bands[i].extent;
    const gap = Math.max(0, bands[i + 1].start - end);
    const centre = end + gap / 2;
    const half = insertBetweenHalfBand(
      gap,
      bands[i].extent,
      bands[i + 1].extent,
      minHalf,
    );
    if (coord >= centre - half && coord <= centre + half) {
      return { kind: 'insert-new', slot: i + 1 };
    }
  }

  let best = 0;
  let bestDist = Math.abs(coord - (first.start + first.extent / 2));
  for (let i = 1; i < bands.length; i += 1) {
    const d = Math.abs(coord - (bands[i].start + bands[i].extent / 2));
    if (d < bestDist) {
      bestDist = d;
      best = i;
    }
  }
  return { kind: 'into-existing', slot: best };
}

/**
 * Map a frame-local X to a column drop target. Serves `column` and the
 * column axis of `grid`, which share their geometry and their
 * `data.frameColumn` cell field.
 *
 * The dragged node is deliberately still part of the solved layout: it
 * is visually in its pre-drag column for the whole gesture, and taking
 * it out would synthesise a fake gap exactly where the user is aiming.
 */
export function pickColumnDropTarget(
  nodes: Node[],
  frameId: string,
  x: number,
  edges: readonly Edge[] = [],
): StructuredDropTarget {
  return pickAxisDropTarget(
    solveStructuredFrameLayout(nodes, frameId, 'compact', { edges }),
    'x',
    x,
  );
}

/**
 * Map a frame-local Y to a row drop target. Serves `row`'s masonry
 * tracks and `grid`'s persistent rows alike — the mode decides which
 * solver produces the bands, not how they are read.
 */
export function pickRowDropTarget(
  nodes: Node[],
  frameId: string,
  y: number,
  edges: readonly Edge[] = [],
): StructuredDropTarget {
  return pickAxisDropTarget(
    solveStructuredFrameLayout(nodes, frameId, 'compact', { edges }),
    'y',
    y,
  );
}

// ── Drag-time drop-zone geometry (live preview) ───────────────────────

/** Frame-local rect + size of the dragged node. Its size is the drop
 *  footprint the preview draws; its position seeds the simulated layout
 *  the solver then re-packs. All coordinates are frame-local (top-left). */
export interface DraggedNodeRect {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Frame-local rect describing where a live drag would land inside a
 * structured frame, so the UI can render a drop indicator.
 *
 * `x` / `y` are the **solver's** projected position for the dragged
 * node under the simulated drop, and `width` / `height` are the dragged
 * node's own — so the rect is literally the footprint the node will
 * occupy on release, in every layout mode. `kind` only distinguishes
 * whether that footprint sits in an existing track or opens a new one,
 * which the overlay renders differently because a brand-new track
 * displaces no peers and so is invisible in the reflow.
 */
export interface StructuredDropZone {
  kind: 'into-existing' | 'insert-new';
  x: number;
  y: number;
  width: number;
  height: number;
  /** Final content-driven Frame size from the simulated structured solver. */
  frameSize: { width: number; height: number };
  /**
   * Where the frame's existing children land in the simulated layout.
   * Drives the live reflow preview: the caller writes these positions
   * onto the real nodes so peers slide aside under the cursor.
   */
  reflow: StructuredReflowEntry[];
  /** Every dragged node's destination when several move together. */
  placements?: DraggedNodeRect[];
  context: StructuredDropContext;
}

/** Frame-local destination of one existing child under the simulated drop. */
export interface StructuredReflowEntry {
  id: string;
  x: number;
  y: number;
}

/**
 * Project a simulated layout onto the frame's *existing* children,
 * skipping the dragged nodes (React Flow owns their positions mid-drag).
 */
function collectReflowPositions(
  nodes: Node[],
  frameId: string,
  draggedIds: ReadonlySet<string>,
  layout: FrameGridLayoutResult | null | undefined,
): StructuredReflowEntry[] {
  if (!layout) return [];
  const out: StructuredReflowEntry[] = [];
  for (const node of nodes) {
    if (node.parentId !== frameId || draggedIds.has(node.id)) continue;
    const next = layout.childPositions.get(node.id);
    if (!next) continue;
    out.push({ id: node.id, x: next.x, y: next.y });
  }
  return out;
}

export interface StructuredDropContextRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Layout context rendered around the precise drop indicator: the
 * frame's track structure under the simulated drop, and which track the
 * drop lands in.
 */
export interface StructuredDropContext {
  axis: FrameGridAxis;
  /**
   * Every track of the frame under the **simulated** (post-drop)
   * layout, in slot order: columns for `column` / `grid`, rows for
   * `row`. Reflowing peers alone leaves the frame's track structure
   * implicit — a column with one short child and a column with none
   * look alike — so the overlay draws these bands to make "how many
   * tracks are there, and which one am I over" readable mid-drag.
   */
  tracks: StructuredDropContextRect[];
  /** Index into {@link tracks} the drop lands in; `-1` when unresolved. */
  activeTrack: number;
  /**
   * Grid-only row bands under the simulated layout, in row order.
   * Empty rows are included while present because they are addressable
   * drop targets; hiding them would misreport the current row count.
   */
  rows: StructuredDropContextRect[];
  /** Index into {@link rows} the drop lands in; `-1` when unresolved. */
  activeRow: number;
}

/**
 * Project a solved layout's track geometry into frame-local bands for
 * the drop overlay. Bands span the solved frame size on the off-axis so
 * a column reads as a full-height stripe (and a row as a full-width
 * one) regardless of how tall its current members happen to be.
 *
 * Indices are preserved verbatim (no empty-track filtering) so they stay
 * aligned with `slotAssignments` / `rowAssignments`.
 */
function describeTrackBands(
  layout: FrameGridLayoutResult | null | undefined,
  axis: FrameGridAxis,
): { tracks: StructuredDropContextRect[]; rows: StructuredDropContextRect[] } {
  if (!layout) return { tracks: [], rows: [] };
  const { width, height } = layout.frameSize;
  const rowBands = (layout.rowTracks ?? []).map((track) => ({
    x: 0,
    y: track.top,
    width,
    height: track.height,
  }));
  if (axis === 'row') return { tracks: rowBands, rows: [] };

  const columnBands = (layout.columnTracks ?? []).map((track) => ({
    x: track.left,
    y: 0,
    width: track.width,
    height,
  }));
  return { tracks: columnBands, rows: axis === 'grid' ? rowBands : [] };
}

/**
 * One dragged node's resolved drop, as the pickers reported it.
 */
export interface StructuredDropRequest {
  nodeId: string;
  /** Where the count-axis picker landed. */
  target: StructuredDropTarget;
  /** `grid` only: where the row picker landed. */
  rowTarget?: StructuredDropTarget;
}

/**
 * Where every child of a structured Frame ends up after a drop.
 *
 * `tracks` is indexed on the mode's count axis (columns for `column`
 * and `grid`, rows for `row`); `rows` is populated for `grid` only.
 * Both cover every child of the frame, not just the dragged ones —
 * opening a track shifts its neighbours, and a grid swap moves the
 * child that was already in the target cell.
 */
export interface StructuredDropAssignment {
  tracks: Map<string, number>;
  rows: Map<string, number>;
  /** Track count after the drop; `count` unless tracks were opened or emptied. */
  count: number;
}

/**
 * Resolve a drop into concrete cell assignments.
 *
 * This is the single definition of what a drop *means*: which track the
 * dragged children take, who gets displaced, and what happens to the
 * tracks and rows they vacate. Both the live preview and the committed
 * drop run it, against the same pre-drag geometry, so what the user
 * sees during the drag is what lands on release.
 *
 * It used to exist twice — once in the preview helper, once in the drag
 * resolver — and the copies had already drifted: only the resolver
 * compacted rows that a move emptied, so releasing the last child of a
 * row made the layout jump. The two also decided "who occupies the
 * target cell" against different column values (pre- vs post-shift),
 * which happened to agree only because opening a track and swapping a
 * cell cannot occur in the same gesture.
 */
/**
 * The nodes of `requests` that arrive in the Frame from outside it: `run` in
 * the order they stand on the canvas (top to bottom, then left to right),
 * `grabbed` the first of them requested. `null` unless there are several.
 */
function arrivingRun(
  nodes: Node[],
  frameId: string,
  requests: readonly StructuredDropRequest[],
): { run: StructuredDropRequest[]; grabbed: StructuredDropRequest } | null {
  const byId = indexById(nodes as NestableNode[]);
  const arriving = requests.filter(
    (request) => byId.get(request.nodeId)?.parentId !== frameId,
  );
  if (arriving.length < 2) return null;
  const canvasPosition = createAbsolutePositionGetter(byId);
  const run = arriving
    .map((request) => ({
      request,
      at: canvasPosition(request.nodeId) ?? { x: 0, y: 0 },
    }))
    .sort((a, b) => a.at.y - b.at.y || a.at.x - b.at.x)
    .map(({ request }) => request);
  return { run, grabbed: arriving[0] };
}

export function planStructuredDrop(
  nodes: Node[],
  frameId: string,
  axis: FrameGridAxis,
  count: number,
  requests: readonly StructuredDropRequest[],
  options: {
    /**
     * The requests are one drag, as the live preview and the committed drop
     * both state. Nodes that arrive in a Grid from outside
     * it then take consecutive cells in reading order, left to right and
     * on to the next row, in the order they stand on the canvas. The run
     * starts in the row under the cursor, on the cell that puts the grabbed
     * node (the first request) under the cursor when the row has room to
     * its left, and moves up whole rows when it would run past the last row
     * the solver has. If any of those cells is taken, the rows from there
     * down make way for the whole run at once. Taken one after another, each
     * node would push the one before it down and the selection would land
     * in reverse, one node to a row.
     */
    underOneCursor?: boolean;
  } = {},
): StructuredDropAssignment {
  const trackAxis: FrameAxis = axis === 'row' ? 'row' : 'column';
  const isGrid = axis === 'grid';

  // Stored cells for every existing child, clamped into range.
  const origTrack = new Map<string, number>();
  const origRow = new Map<string, number>();
  const childIds: string[] = [];
  for (const node of nodes) {
    if (node.parentId !== frameId) continue;
    origTrack.set(
      node.id,
      clampInt(readFrameTrack(node, trackAxis) ?? 0, 0, count - 1),
    );
    if (isGrid) origRow.set(node.id, Math.max(0, readFrameGridRow(node) ?? 0));
    childIds.push(node.id);
  }

  const tracks = new Map(origTrack);
  const rows = new Map(origRow);
  // A dragged node arriving from outside the frame has no stored cell.
  for (const request of requests) {
    if (!tracks.has(request.nodeId)) childIds.push(request.nodeId);
  }

  // ── Count axis ──────────────────────────────────────────────────
  // Opening a track is only offered for a single-node drag: several
  // dragged nodes share one cursor, so there is no one gap to open.
  const insertRequest =
    requests.length === 1 &&
    requests[0].target.kind === 'insert-new' &&
    count < FRAME_GRID_MAX_COUNT
      ? requests[0]
      : null;

  if (insertRequest) {
    const opened = insertRequest.target.slot; // ∈ [0, count]
    for (const id of childIds) {
      if (id === insertRequest.nodeId) continue;
      const track = tracks.get(id);
      if (track !== undefined && track >= opened) tracks.set(id, track + 1);
    }
    tracks.set(insertRequest.nodeId, opened);
  } else {
    for (const request of requests) {
      const slot =
        request.target.kind === 'into-existing'
          ? request.target.slot
          : Math.min(request.target.slot, count - 1);
      tracks.set(request.nodeId, slot);
    }
  }

  const firstRequest = requests[0];
  const columnShift = firstRequest
    ? (tracks.get(firstRequest.nodeId) ?? 0) -
      (origTrack.get(firstRequest.nodeId) ?? 0)
    : 0;
  const rowShift = firstRequest
    ? (firstRequest.rowTarget?.slot ?? 0) -
      (origRow.get(firstRequest.nodeId) ?? 0)
    : 0;
  const isGridGroup =
    isGrid &&
    requests.length > 1 &&
    requests.every(
      (request) =>
        origTrack.has(request.nodeId) &&
        origRow.has(request.nodeId) &&
        request.target.kind === 'into-existing' &&
        request.rowTarget !== undefined &&
        request.rowTarget.kind === firstRequest.rowTarget?.kind &&
        (tracks.get(request.nodeId) ?? 0) -
          (origTrack.get(request.nodeId) ?? 0) ===
          columnShift &&
        request.rowTarget.slot - (origRow.get(request.nodeId) ?? 0) ===
          rowShift,
    );
  // Empty bands inside the moved block are part of its shape, not disposable gaps.
  const retainGroupSpan = (
    occupied: Set<number>,
    assignments: Map<string, number>,
  ) => {
    if (!isGridGroup) return;
    const values = requests.map(
      (request) => assignments.get(request.nodeId) ?? 0,
    );
    for (let slot = Math.min(...values); slot <= Math.max(...values); slot++)
      occupied.add(slot);
  };

  // ── Grid rows ───────────────────────────────────────────────────
  if (isGrid) {
    const movingIds = new Set(requests.map((request) => request.nodeId));
    if (isGridGroup) {
      const targetRows = requests.map(
        (request) => request.rowTarget?.slot ?? 0,
      );
      // Clamp the whole block, never its individual cells, to the solver's row bound.
      const sourceRows = requests.map(
        (request) => origRow.get(request.nodeId) ?? 0,
      );
      const rowCeiling = Math.min(
        gridRowLimit(childIds.length),
        Math.max(
          gridRowCeiling(childIds.length),
          Math.max(...sourceRows) - Math.min(...sourceRows),
        ),
      );
      const correction = Math.max(
        -Math.min(...targetRows),
        Math.min(0, rowCeiling - Math.max(...targetRows)),
      );
      for (let index = 0; index < targetRows.length; index++)
        targetRows[index] += correction;
      const top = Math.min(...targetRows);
      const span = Math.max(...targetRows) - top + 1;
      const occupied = childIds.some(
        (id) =>
          !movingIds.has(id) &&
          requests.some(
            (request, index) =>
              tracks.get(request.nodeId) === tracks.get(id) &&
              rows.get(id) === targetRows[index],
          ),
      );
      if (firstRequest.rowTarget?.kind === 'insert-new' || occupied) {
        for (const id of childIds) {
          const row = rows.get(id);
          if (!movingIds.has(id) && row !== undefined && row >= top)
            rows.set(id, row + span);
        }
      }
      requests.forEach((request, index) =>
        rows.set(request.nodeId, targetRows[index]),
      );
    } else {
      const arrival =
        options.underOneCursor && !insertRequest
          ? arrivingRun(nodes, frameId, requests)
          : null;
      const inRun = new Set(arrival?.run.map((request) => request.nodeId));
      // Moves inside the Grid first: the run then makes room among the
      // cells as those leave them, and no cell is given out twice.
      for (const request of requests) {
        if (inRun.has(request.nodeId)) continue;
        const targetRow = request.rowTarget?.slot ?? 0;
        const targetTrack = tracks.get(request.nodeId) ?? 0;
        // Column insertion already creates empty cells; explicit row requests work in batches too.
        if (!insertRequest && request.rowTarget?.kind === 'insert-new') {
          for (const id of childIds) {
            if (id === request.nodeId) continue;
            const row = rows.get(id);
            if (row !== undefined && row >= targetRow) rows.set(id, row + 1);
          }
          rows.set(request.nodeId, targetRow);
          continue;
        }
        // Read the occupant against the POST-shift columns, so the answer
        // does not depend on whether a track was opened this gesture.
        const occupantId = childIds.find(
          (id) =>
            id !== request.nodeId &&
            tracks.get(id) === targetTrack &&
            rows.get(id) === targetRow,
        );
        const sourceRow = origRow.get(request.nodeId);
        const sourceTrack = origTrack.get(request.nodeId);

        if (sourceRow !== undefined && sourceTrack !== undefined) {
          // Moving within the frame: trade places with the occupant so no
          // unrelated cell has to shift.
          if (occupantId) {
            tracks.set(occupantId, sourceTrack);
            rows.set(occupantId, sourceRow);
          }
          rows.set(request.nodeId, targetRow);
          continue;
        }

        // Arriving from outside: there is no cell to trade, so the
        // occupied row and everything below it move down one.
        if (occupantId) {
          for (const id of childIds) {
            const row = rows.get(id);
            if (row !== undefined && row >= targetRow) rows.set(id, row + 1);
          }
        }
        rows.set(request.nodeId, targetRow);
      }
      if (arrival) {
        const { run, grabbed } = arrival;
        const cursorRow = grabbed.rowTarget?.slot ?? 0;
        const wanted = Math.max(
          cursorRow * count,
          cursorRow * count +
            (tracks.get(grabbed.nodeId) ?? 0) -
            run.indexOf(grabbed),
        );
        // Bound the whole run, never its cells one by one, to the rows the
        // solver has: a cell past them is pulled back beside the ones before
        // it, which would put the end of the run ahead of its start.
        const overflow = Math.max(
          0,
          Math.floor((wanted + run.length - 1) / count) -
            gridRowLimit(childIds.length),
        );
        const first = Math.max(0, wanted - overflow * count);
        const row = Math.floor(first / count);
        const cells = run.map((_, index) => ({
          track: (first + index) % count,
          row: Math.floor((first + index) / count),
        }));
        const taken = childIds.some(
          (id) =>
            !inRun.has(id) &&
            cells.some(
              (cell) =>
                tracks.get(id) === cell.track && rows.get(id) === cell.row,
            ),
        );
        if (taken || grabbed.rowTarget?.kind === 'insert-new') {
          const span = cells[cells.length - 1].row - row + 1;
          for (const id of childIds) {
            const at = rows.get(id);
            if (!inRun.has(id) && at !== undefined && at >= row)
              rows.set(id, at + span);
          }
        }
        run.forEach((request, index) => {
          tracks.set(request.nodeId, cells[index].track);
          rows.set(request.nodeId, cells[index].row);
        });
      }
    }

    // Compact vacant rows outside the moved group's span. Interior blanks
    // preserve its shape; gridRowCount is materialized again by layout.
    const occupiedRows = new Set(rows.values());
    retainGroupSpan(occupiedRows, rows);
    const emptiedRow = [...new Set(origRow.values())].some(
      (row) => !occupiedRows.has(row),
    );
    if (emptiedRow) {
      const remap = new Map<number, number>();
      [...occupiedRows]
        .sort((a, b) => a - b)
        .forEach((row, index) => remap.set(row, index));
      for (const [id, row] of rows) rows.set(id, remap.get(row) ?? 0);
    }
  }

  // ── Count-axis compaction ───────────────────────────────────────
  const occupiedTracks = new Set(tracks.values());
  retainGroupSpan(occupiedTracks, tracks);
  const trackEmptied = [...origTrack.values()].some(
    (track) => !occupiedTracks.has(track),
  );
  if (insertRequest || trackEmptied) {
    const remap = new Map<number, number>();
    [...occupiedTracks]
      .sort((a, b) => a - b)
      .forEach((track, index) => remap.set(track, index));
    for (const [id, track] of tracks) tracks.set(id, remap.get(track) ?? 0);
    return {
      tracks,
      rows,
      count: Math.max(FRAME_GRID_MIN_COUNT, occupiedTracks.size),
    };
  }

  return { tracks, rows, count };
}

/**
 * `nodes` as a drop would leave them before the layout runs: each dragged
 * node a child of the Frame at its dragged rect with the placement `dataOf`
 * names, added when it is not among `nodes`; every other node as `other`
 * returns it.
 */
function withDraggedInFrame(
  nodes: Node[],
  frameId: string,
  dragged: readonly DraggedNodeRect[],
  dataOf: (id: string) => Record<string, unknown>,
  other: (node: Node) => Node,
): Node[] {
  const rects = new Map(dragged.map((rect) => [rect.id, rect]));
  const placed = (rect: DraggedNodeRect, node?: Node): Node =>
    ({
      type: 'text',
      ...node,
      id: rect.id,
      parentId: frameId,
      position: { x: rect.x, y: rect.y },
      data: { ...node?.data, ...dataOf(rect.id) },
      style: { ...node?.style, width: rect.width, height: rect.height },
      measured: { width: rect.width, height: rect.height },
    }) as Node;
  const found = new Set<string>();
  const result = nodes.map((node) => {
    const rect = rects.get(node.id);
    if (!rect) return other(node);
    found.add(node.id);
    return placed(rect, node);
  });
  for (const rect of dragged) {
    if (!found.has(rect.id)) result.push(placed(rect));
  }
  return result;
}

/** A drag released over a structured Frame. */
export interface StructuredDrag {
  /** Parents, cells and track keys from before the drag. */
  nodes: Node[];
  frameId: string;
  axis: FrameGridAxis;
  /** The Frame's track count before the drop. */
  count: number;
  /**
   * Every dragged node that lands in the Frame, the grabbed one first, at
   * its frame-local rect.
   */
  dragged: readonly DraggedNodeRect[];
  /** The track under the cursor, or the gap it opens. */
  target: StructuredDropTarget;
  /** `grid` only: the row under the cursor, or the gap it opens. */
  rowTarget?: StructuredDropTarget;
}

/** What a {@link StructuredDrag} does to its Frame. */
export interface StructuredDragPlan {
  /** The cell of every child after the drop, and the track count. */
  assignment: StructuredDropAssignment;
  /**
   * The drag's nodes as the drop leaves them, before layout: the dragged
   * nodes in the Frame, cells written, and in a Column / Row the track keys
   * that give the children their reading order.
   */
  nodes: Node[];
  /** The Frame solved from `nodes`; `null` when it cannot be laid out. */
  layout: FrameGridLayoutResult | null;
  /** Whether the drop opens a new track or, in a Grid, a new row. */
  opens: 'track' | 'row' | null;
}

/**
 * Decide what a drag does to the structured Frame it is released over. The
 * live preview and the committed drop both call this and nothing else to
 * make that decision: the preview draws `layout`, the commit turns
 * `assignment` and the keys on `nodes` into commands. A rule about where
 * dragged nodes land belongs in here, so that it cannot hold for one of
 * them only.
 *
 * - **Grid.** A selection inside the Grid moves in cell space and keeps its
 *   shape; nodes arriving from outside take a run of cells from the one
 *   under the cursor ({@link planStructuredDrop}, `underOneCursor`).
 * - **Column / Row.** The selection follows the grabbed node to another
 *   track or stays in its own ({@link masonryDragTrack}), and within a
 *   track lands as one block where the grabbed node is released
 *   ({@link solveMasonryPlacement}).
 */
export function planStructuredDrag(
  drag: StructuredDrag,
  layoutOptions: StructuredLayoutOptions = {},
): StructuredDragPlan {
  const { nodes, frameId, axis, count, dragged, target } = drag;
  const ids = dragged.map((rect) => rect.id);
  const grabbedId = ids[0];
  const opensTrack =
    target.kind === 'insert-new' && count < FRAME_GRID_MAX_COUNT;
  // Every other child of the Frame, and the Frame itself, as the plan
  // leaves them.
  const settled =
    (assignment: StructuredDropAssignment, trackField: string) =>
    (node: Node): Node => {
      if (node.id === frameId) {
        return assignment.count === count
          ? node
          : { ...node, data: { ...node.data, gridCount: assignment.count } };
      }
      if (node.parentId !== frameId) return node;
      const track = assignment.tracks.get(node.id);
      const row = assignment.rows.get(node.id);
      if (track === undefined && row === undefined) return node;
      return {
        ...node,
        data: {
          ...node.data,
          ...(track === undefined ? {} : { [trackField]: track }),
          ...(row === undefined ? {} : { frameRow: row }),
        },
      };
    };

  if (axis === 'grid') {
    const rowTarget = drag.rowTarget ?? { kind: 'into-existing', slot: 0 };
    const group = getGridDragGroup(nodes, frameId, ids);
    const assignment = planStructuredDrop(
      nodes,
      frameId,
      'grid',
      count,
      group
        ? gridDragRequests(group, grabbedId, { target, rowTarget }, count)
        : ids.map((nodeId) => ({ nodeId, target, rowTarget })),
      { underOneCursor: true },
    );
    const placed = withDraggedInFrame(
      nodes,
      frameId,
      dragged,
      (id) => ({
        frameColumn: assignment.tracks.get(id) ?? 0,
        frameRow: assignment.rows.get(id) ?? rowTarget.slot,
      }),
      settled(assignment, 'frameColumn'),
    );
    return {
      assignment,
      nodes: placed,
      layout: solveStructuredFrameLayout(
        placed,
        frameId,
        'compact',
        layoutOptions,
      ),
      // A track break outranks a row break (see `planStructuredDrop`).
      opens: opensTrack
        ? 'track'
        : rowTarget.kind === 'insert-new'
          ? 'row'
          : null,
    };
  }

  // Masonry modes own exactly one axis, and it is the one the mode is
  // named after, so the cell field follows directly from `axis`.
  const trackAxis: FrameAxis = axis === 'row' ? 'row' : 'column';
  const trackField = axis === 'row' ? 'frameRow' : 'frameColumn';
  // A Frame already at the maximum track count cannot open another.
  const cursorTrack = Math.min(target.slot, count - 1);
  const assignment = planStructuredDrop(
    nodes,
    frameId,
    axis,
    count,
    ids.map((nodeId) => ({
      nodeId,
      target: opensTrack
        ? target
        : {
            kind: 'into-existing',
            slot: masonryDragTrack(
              nodes,
              frameId,
              trackAxis,
              count,
              grabbedId,
              nodeId,
              cursorTrack,
            ),
          },
    })),
  );
  const placed = withDraggedInFrame(
    nodes,
    frameId,
    dragged,
    (id) => ({ [trackField]: assignment.tracks.get(id) ?? 0 }),
    settled(assignment, trackField),
  );
  const movedIds = new Set(ids);
  const layout = solveMasonryPlacement(
    placed,
    frameId,
    movedIds,
    { ids: movedIds, anchorId: grabbedId, previous: nodes },
    layoutOptions,
  );
  // A moved child reads where its coordinate puts it and is keyed for that
  // place; the children it passed keep their keys.
  const keys = layout?.layoutOrder
    ? trackKeyChanges(
        layout.layoutOrder,
        new Map(placed.map((node) => [node.id, node])),
        movedIds,
      )
    : new Map<string, string>();
  return {
    assignment,
    nodes:
      keys.size === 0
        ? placed
        : placed.map((node) => {
            const key = keys.get(node.id);
            return key === undefined
              ? node
              : { ...node, data: { ...node.data, trackKey: key } };
          }),
    layout,
    opens: opensTrack ? 'track' : null,
  };
}

/**
 * A selection inside one Grid, which moves in cell space independently of
 * rendered sizes: `ids` when each is a child of the Grid in a cell of its
 * own, else `null`.
 */
export function getGridDragGroup(
  nodes: Node[],
  frameId: string,
  ids: readonly string[],
): Node[] | null {
  if (
    ids.length < 2 ||
    readFrameGridConfig(nodes.find((node) => node.id === frameId))?.axis !==
      'grid'
  )
    return null;
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const group: Node[] = [];
  for (const id of ids) {
    const node = byId.get(id);
    if (
      !node ||
      node.parentId !== frameId ||
      readFrameGridRow(node) === undefined ||
      readFrameTrack(node, 'column') === undefined
    )
      return null;
    group.push(node);
  }
  return new Set(
    group.map(
      (node) => `${readFrameTrack(node, 'column')}:${readFrameGridRow(node)}`,
    ),
  ).size === group.length
    ? group
    : null;
}

/** The cell each member of a Grid selection moves to, the block kept whole. */
export function gridDragRequests(
  group: Node[],
  anchorId: string,
  drop: { target: StructuredDropTarget; rowTarget: StructuredDropTarget },
  count: number,
): StructuredDropRequest[] {
  const columns = group.map((node) => readFrameTrack(node, 'column') ?? 0);
  const rows = group.map((node) => readFrameGridRow(node) ?? 0);
  const anchor = group.findIndex((node) => node.id === anchorId);
  const shift = Math.max(
    -Math.min(...columns),
    Math.min(
      count - 1 - Math.max(...columns),
      drop.target.slot - columns[Math.max(0, anchor)],
    ),
  );
  // A gap names the top of the whole block; a cell names the grabbed member.
  const rowShift = Math.max(
    -Math.min(...rows),
    drop.rowTarget.slot -
      (drop.rowTarget.kind === 'insert-new'
        ? Math.min(...rows)
        : rows[Math.max(0, anchor)]),
  );
  return group.map((node, index) => ({
    nodeId: node.id,
    target: { kind: 'into-existing', slot: columns[index] + shift },
    rowTarget: { ...drop.rowTarget, slot: rows[index] + rowShift },
  }));
}

/**
 * Build the on-canvas indicator rect for a live drag hovering over a
 * structured frame. The drop **decision** is delegated to
 * {@link pickColumnDropTarget} / {@link pickRowDropTarget} — the exact
 * same call `resolveNodeDragStop` makes on release — so the preview can
 * never disagree with the committed drop. This helper only adds the
 * matching geometry.
 *
 * Every mode reports the **same** rect: the position the simulated
 * solver assigns the dragged node, at the dragged node's own size. The
 * masonry modes used to substitute a hand-computed insertion caret,
 * which meant re-deriving the solver's intra-track spacing beside the
 * solver — two implementations of one layout, free to drift, and a
 * weaker answer than the footprint the grid mode was already able to
 * show. Simulating once and reading the position back removes both
 * problems.
 *
 * `dragged` is the frame-local rect of the node under the cursor.
 * Without it there is no footprint to project and no drop to preview,
 * so the helper reports `null` rather than inventing a placeholder.
 *
 * Returns `null` when the frame is missing or the simulated layout does
 * not place the dragged node. All coordinates are frame-local; the
 * caller offsets by the frame's absolute position.
 */
export function describeStructuredDropZone(
  nodes: Node[],
  frameId: string,
  framePoint: { x: number; y: number },
  axis: FrameGridAxis,
  count: number,
  dragged?: DraggedNodeRect,
  options: StructuredLayoutOptions & {
    target?: StructuredDropTarget;
    rowTarget?: StructuredDropTarget;
    /**
     * Frame-local rects of the other nodes dragged with `dragged` that land
     * in this Frame too.
     */
    companions?: readonly DraggedNodeRect[];
  } = {},
): StructuredDropZone | null {
  const frame = nodes.find((n) => n.id === frameId);
  if (!frame || !dragged) return null;

  // Explicit pointer targets need only the simulated post-drop solve.
  const preDrop =
    !options.target || (axis === 'grid' && !options.rowTarget)
      ? solveStructuredFrameLayout(nodes, frameId, 'compact', options)
      : null;
  const target =
    options.target ??
    (axis !== 'row'
      ? pickAxisDropTarget(preDrop, 'x', framePoint.x)
      : pickAxisDropTarget(preDrop, 'y', framePoint.y));
  const rowTarget =
    axis === 'grid'
      ? (options.rowTarget ?? pickAxisDropTarget(preDrop, 'y', framePoint.y))
      : undefined;

  // What the drop does is decided by the one planner the commit runs too;
  // this function only reads the outcome back as rects to draw.
  const moved = [dragged, ...(options.companions ?? [])];
  const { assignment, layout, opens } = planStructuredDrag(
    { nodes, frameId, axis, count, dragged: moved, target, rowTarget },
    options,
  );
  const position = layout?.childPositions.get(dragged.id);
  if (!layout || !position) return null;
  const bands = describeTrackBands(layout, axis);

  return {
    kind: opens ? 'insert-new' : 'into-existing',
    x: position.x,
    y: position.y,
    width: dragged.width,
    height: dragged.height,
    frameSize: layout.frameSize,
    reflow: collectReflowPositions(
      nodes,
      frameId,
      new Set(moved.map((rect) => rect.id)),
      layout,
    ),
    ...(moved.length > 1
      ? {
          placements: moved.flatMap((rect) => {
            const next = layout.childPositions.get(rect.id);
            return next ? [{ ...rect, x: next.x, y: next.y }] : [];
          }),
        }
      : {}),
    context: {
      axis,
      tracks: bands.tracks,
      activeTrack:
        layout.slotAssignments.get(dragged.id) ??
        assignment.tracks.get(dragged.id) ??
        0,
      rows: bands.rows,
      activeRow: rowTarget
        ? (layout.rowAssignments?.get(dragged.id) ?? rowTarget.slot)
        : -1,
    },
  };
}

// ── Executor integration: apply layout to nodes in-place ──────────────

/**
 * Apply structured (`column` / `row` / `grid`) layout to every frame in
 * `frameIds` that opted into it via `data.layoutMode`. Free-mode frames
 * are skipped (caller's `fitFrames` handles them).
 *
 * Returns the new nodes array and the set of frame IDs that were
 * actually relaid out — the executor uses this set to subtract from
 * its bounding-box `fitFrames` pass, since structured frames already
 * carry their own content-driven size from this pass.
 *
 * Mutations applied per handled frame:
 * - Children's `position` — `result.childPositions`
 * - Children's axis-named cell field — `result.slotAssignments`
 * - Grid children's `data.frameRow` — `result.rowAssignments`
 * - Frame's `data.gridCount` — `result.effectiveCount` (so a track the
 *   layout dropped is reflected in the stored count and the UI stepper)
 * - Frame's `style.width` / `style.height` / `measured` — `result.frameSize`,
 *   **only when** `getFrameSizing(frame) === 'hug'`. Manual-sized
 *   structured frames keep their user-pinned size; children still get
 *   re-packed by the solver (positions / cells) but may overflow
 *   the frame box on the main axis (start-aligned, allowed to spill).
 *
 * `fillFrameIds` selects the empty-track policy per frame: those in the
 * set use `'fill'` (spread children to occupy every requested track — * the count stepper's intent), everything else uses `'compact'` (drop
 * tracks that organic child changes left empty). The frame owns this
 * decision; callers (e.g. `DELETE_NODES`) only need to report the frame
 * as affected.
 *
 * Pure (returns new arrays); the input is left untouched.
 */
export function applyStructuredFrameRelayout(
  nodes: Node[],
  frameIds: Iterable<string>,
  fillFrameIds?: Iterable<string>,
  options: {
    edges?: readonly Edge[];
    frozenGuttersByFrame?: ReadonlyMap<string, StructuredGutterSizes>;
    resizedFrameIds?: ReadonlySet<string>;
  } = {},
): { nodes: Node[]; handledFrameIds: Set<string> } {
  const handled = new Set<string>();
  const seen = new Set<string>();
  const fillSet = fillFrameIds ? new Set(fillFrameIds) : null;
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const depthCache = new Map<string, number>();
  const depthOf = (id: string): number => {
    const cached = depthCache.get(id);
    if (cached !== undefined) return cached;
    const visited = new Set<string>();
    let depth = 0;
    let parentId = nodeById.get(id)?.parentId;
    while (parentId && !visited.has(parentId)) {
      visited.add(parentId);
      depth += 1;
      parentId = nodeById.get(parentId)?.parentId;
    }
    depthCache.set(id, depth);
    return depth;
  };
  const orderedFrameIds = [...frameIds].sort(
    (left, right) => depthOf(right) - depthOf(left),
  );

  // Compute layout for each opted-in frame against the evolving array.
  let working = nodes;

  for (const frameId of orderedFrameIds) {
    if (seen.has(frameId)) continue;
    seen.add(frameId);

    const frame = working.find((n) => n.id === frameId);
    const cfg = readFrameGridConfig(frame);
    if (!cfg) continue;

    const policy = fillSet?.has(frameId) ? 'fill' : 'compact';
    const layoutOptions: StructuredLayoutOptions = {
      edges: options.edges,
      frozenGutters: options.frozenGuttersByFrame?.get(frameId),
      responsiveMetrics:
        options.resizedFrameIds?.has(frameId) && frame
          ? frameResponsiveMetricsForSize(
              getNodeSize(frame).width,
              getNodeSize(frame).height,
            )
          : undefined,
    };
    const result = solveStructuredFrameLayout(
      working,
      frameId,
      policy,
      layoutOptions,
    );
    if (!result) continue;

    handled.add(frameId);

    // PR 2: structured frames respect per-frame sizing.
    //   • `hug`    — write the solver's content-driven frame size into
    //                `style` + `measured` so the frame wraps its
    //                children (and ancestor fits cascade correctly).
    //   • `manual` — keep the user-pinned frame size untouched; only
    //                children positions / cells and the frame's
    //                `gridCount` are written. Children may overflow on
    //                the main axis when the user pins a frame smaller
    //                than its packed content; that's the documented
    //                trade-off for unlocking `column|row + manual`.
    const sizing = getFrameSizing(frame);
    const writeFrameSize = sizing === 'hug';
    // Column / Row reading order is stored on the children: only a child
    // that has no key for the place the solver read it in gets one.
    const trackKeys = result.layoutOrder
      ? trackKeyChanges(
          result.layoutOrder,
          new Map(working.map((node) => [node.id, node])),
        )
      : new Map<string, string>();

    working = working.map((n) => {
      // Frame itself — for `hug`, write content-driven size into both
      // style + measured so any ancestor frame's fit pass (cascade)
      // sees the post-layout size. For `manual`, leave style/measured
      // alone (user owns the size). Always persist the effective track
      // count so a dropped (compacted) track shrinks `gridCount`.
      if (n.id === frameId) {
        const prevMeasured = (n.measured ?? {}) as {
          width?: number;
          height?: number;
        };
        const prevData = (n.data ?? {}) as Record<string, unknown>;
        const gridChanged =
          (prevData as { gridCount?: number }).gridCount !==
          result.effectiveCount;
        const nextData = {
          ...prevData,
          gridCount: result.effectiveCount,
        };
        if (!writeFrameSize) {
          if (!gridChanged) return n;
          return {
            ...n,
            data: nextData,
          };
        }
        return {
          ...n,
          ...(gridChanged ? { data: nextData } : {}),
          style: {
            ...(n.style ?? {}),
            width: result.frameSize.width,
            height: result.frameSize.height,
          },
          measured: {
            ...prevMeasured,
            width: result.frameSize.width,
            height: result.frameSize.height,
          },
        };
      }
      // Direct children — position + cell only (sizes are content-driven
      // and owned by each child; the solver never overrides them).
      if (n.parentId !== frameId) return n;
      const trackAxis: FrameAxis = cfg.axis === 'row' ? 'row' : 'column';
      const trackField = cfg.axis === 'row' ? 'frameRow' : 'frameColumn';
      const nextPos = result.childPositions.get(n.id);
      const nextSlot = result.slotAssignments.get(n.id);
      const nextRow = result.rowAssignments?.get(n.id);
      const dataRec = (n.data ?? {}) as Record<string, unknown>;
      const priorSlot = readFrameTrack(n, trackAxis);
      const priorRow = readFrameGridRow(n);
      // The pre-split `frameSlot` is read-only: seeing one means this
      // child predates the axis split, so the relayout takes the chance
      // to rewrite it as the axis-named field. Tracked separately from
      // `slotChanged` because the value itself is usually unchanged —
      // it is the *field* that moves.
      const shedsLegacy = 'frameSlot' in dataRec;
      const nextTrackKey = trackKeys.get(n.id);
      const posChanged =
        !!nextPos && (n.position.x !== nextPos.x || n.position.y !== nextPos.y);
      const slotChanged =
        typeof nextSlot === 'number' && priorSlot !== nextSlot;
      const rowChanged = typeof nextRow === 'number' && priorRow !== nextRow;
      if (
        !posChanged &&
        !slotChanged &&
        !rowChanged &&
        !shedsLegacy &&
        nextTrackKey === undefined
      )
        return n;
      const dataChanged =
        slotChanged || rowChanged || shedsLegacy || nextTrackKey !== undefined;
      let nextData: Record<string, unknown> | undefined;
      if (dataChanged) {
        nextData = { ...dataRec };
        delete nextData.frameSlot;
        if (typeof nextSlot === 'number') nextData[trackField] = nextSlot;
        if (typeof nextRow === 'number') nextData.frameRow = nextRow;
        if (nextTrackKey !== undefined) nextData.trackKey = nextTrackKey;
      }
      return {
        ...n,
        ...(posChanged && nextPos ? { position: nextPos } : {}),
        ...(nextData ? { data: nextData } : {}),
      };
    });
  }

  return { nodes: working, handledFrameIds: handled };
}

function masonryOrderRanks(
  nodes: Node[],
  frameId: string,
  axis: 'column' | 'row',
  options: StructuredLayoutOptions,
): Map<string, number> {
  return trackOrderRanks(
    nodes.filter((node) => node.parentId === frameId),
    (child) => readFrameTrack(child, axis),
    options.masonryMovedNodeIds,
  );
}

/**
 * The track a node dragged with others lands in. A selection follows the grabbed node: released
 * over another track than the grabbed node's own, all of it goes there;
 * released over its own, every node already in the Frame keeps the track it
 * is in, so moving a selection that spans tracks along them does not pull
 * it into one. `nodes` must carry the parents and tracks from before the
 * drag.
 */
function masonryDragTrack(
  nodes: readonly Node[],
  frameId: string,
  axis: FrameAxis,
  count: number,
  grabbedId: string,
  nodeId: string,
  cursorTrack: number,
): number {
  const own = (id: string): number | undefined => {
    const node = nodes.find((candidate) => candidate.id === id);
    return node?.parentId === frameId
      ? clampInt(readFrameTrack(node, axis) ?? 0, 0, count - 1)
      : undefined;
  };
  return own(grabbedId) === cursorTrack
    ? (own(nodeId) ?? cursorTrack)
    : cursorTrack;
}

/** Which moved nodes travel as one block, and the state their move is measured against. */
interface MasonryGather {
  ids: ReadonlySet<string>;
  /** The grabbed node: the block lands where it does. */
  anchorId?: string;
  /** The nodes as they stood before the move: parents, tracks and track keys. */
  previous: readonly Node[];
}

/**
 * Whether placing each of `gather.ids` by its own coordinate (`order`) leaves
 * the Frame reading as it did: every gathered child was already keyed in the
 * track it is in now, and no keyed child stands out of key order.
 *
 * "The track it is in now" is not its number. Emptying a track renumbers the
 * ones after it, so a child that left track 0 for track 1 can carry 0 again.
 * Tracks are the same only while the children that shared one still share
 * one and no two tracks have become one.
 */
function keepsReadingOrder(
  nodes: Node[],
  frameId: string,
  gather: MasonryGather,
  order: FrameLayoutOrder,
): boolean {
  const frame = nodes.find((node) => node.id === frameId);
  const axis = frame?.data.layoutMode === 'row' ? 'row' : 'column';
  const before = new Map(gather.previous.map((node) => [node.id, node]));
  const children = nodes.filter((node) => node.parentId === frameId);
  const trackNow = new Map<number | undefined, number | undefined>();
  const trackBefore = new Map<number | undefined, number | undefined>();
  for (const child of children) {
    const was = before.get(child.id);
    if (was?.parentId !== frameId) {
      if (gather.ids.has(child.id)) return false;
      continue;
    }
    if (gather.ids.has(child.id) && readTrackKey(child) === undefined)
      return false;
    const from = readFrameTrack(was, axis);
    const to = readFrameTrack(child, axis);
    if (trackNow.has(from) ? trackNow.get(from) !== to : trackBefore.has(to))
      return false;
    trackNow.set(from, to);
    trackBefore.set(to, from);
  }
  const ranks = trackOrderRanks(children, (child) =>
    readFrameTrack(child, axis),
  );
  return order.every((track) => {
    let last = -1;
    return track.every((id) => {
      const rank = ranks.get(id);
      if (rank === undefined) return true;
      if (rank < last) return false;
      last = rank;
      return true;
    });
  });
}

/**
 * Solve a Column / Row Frame for a drag, for {@link planStructuredDrag}:
 * `movedIds` are read by their live coordinate instead of their track key,
 * and those also named in `gather.ids` enter each track as one contiguous
 * block.
 *
 * A move that leaves every member in its own place is not a regrouping, so
 * the block only forms once the move actually changes the reading order.
 */
function solveMasonryPlacement(
  nodes: Node[],
  frameId: string,
  movedIds: ReadonlySet<string>,
  gather: MasonryGather,
  options: StructuredLayoutOptions = {},
): FrameGridLayoutResult | null {
  const solve = (block?: ReadonlySet<string>) =>
    solveStructuredFrameLayout(nodes, frameId, 'compact', {
      ...options,
      masonryMovedNodeIds: movedIds,
      masonryBlockNodeIds: block,
      masonryBlockAnchorId: gather.anchorId,
    });
  const individual = solve();
  if (
    !individual?.layoutOrder ||
    gather.ids.size < 2 ||
    keepsReadingOrder(nodes, frameId, gather, individual.layoutOrder)
  )
    return individual;
  return solve(gather.ids);
}

/**
 * Give the children of a Column / Row Frame their track keys in the order
 * they read in now, without changing geometry. `movedIds` are read by their
 * coordinate instead of their key: this is how a moved child takes its new
 * place.
 */
export function withMasonryLayoutOrder(
  nodes: Node[],
  frameId: string,
  movedIds: ReadonlySet<string> = new Set(),
  edges: readonly Edge[] = [],
): Node[] {
  const frame = nodes.find((node) => node.id === frameId);
  const mode = frame?.data.layoutMode;
  if (!frame || (mode !== 'column' && mode !== 'row')) return nodes;
  const order = solveStructuredFrameLayout(nodes, frameId, 'compact', {
    edges,
    masonryMovedNodeIds: movedIds,
  })?.layoutOrder;
  if (!order) return nodes;
  // A moved child reads where its coordinate puts it and is keyed for that
  // place; the children it passed keep their keys.
  const keys = trackKeyChanges(
    order,
    new Map(nodes.map((node) => [node.id, node])),
    movedIds,
  );
  if (keys.size === 0) return nodes;
  return nodes.map((node) => {
    const key = keys.get(node.id);
    return key === undefined
      ? node
      : { ...node, data: { ...node.data, trackKey: key } };
  });
}

export function describeFrameLayout(
  nodes: Node[],
  frameId: string,
): FrameLayoutDescription | undefined {
  const frame = nodes.find((node) => node.id === frameId);
  const mode = frame?.data.layoutMode;
  if (mode !== 'column' && mode !== 'row' && mode !== 'grid') return undefined;
  if (mode === 'grid') {
    const children = nodes.filter((node) => node.parentId === frameId);
    const cells = children.flatMap((node) => {
      const column = readFrameTrack(node, 'column');
      const row = readFrameGridRow(node);
      return column === undefined || row === undefined
        ? []
        : [{ nodeId: node.id, column, row }];
    });
    if (cells.length === children.length)
      return {
        mode,
        cells: cells.sort((a, b) => a.row - b.row || a.column - b.column),
      };
  }
  // Locks prevent mutations, not inspection of the current logical layout.
  const readable = frame?.data.locked
    ? nodes.map((node) =>
        node.id === frameId
          ? { ...node, data: { ...node.data, locked: false } }
          : node,
      )
    : nodes;
  const result = solveStructuredFrameLayout(readable, frameId);
  if (mode !== 'grid') return { mode, tracks: result?.layoutOrder ?? [] };
  return {
    mode,
    cells: [...(result?.slotAssignments ?? [])].map(([nodeId, column]) => ({
      nodeId,
      column,
      row: result?.rowAssignments?.get(nodeId) ?? 0,
    })),
  };
}
