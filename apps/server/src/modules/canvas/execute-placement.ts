// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * What an Agent is told about where its write left the nodes it placed:
 * which of them cover another node, and which have a height no page has
 * measured yet.
 *
 * Read from the stored Space after the write, not from the write itself,
 * for two reasons. A node whose height follows its content (an auto-height
 * Note, a Text, a Question) is stored with a placeholder until a page
 * measures it, so the overlaps of the write as committed would be computed
 * against a height that is not the node's. And a repeated request is
 * answered from its stored outcome, which holds ids, not geometry.
 *
 * A page that shows the Space measures within a few seconds, so the
 * report waits that long for the heights it needs and then reads.
 *
 * When no measurement arrives the report settles the height itself, so that
 * what it says about overlaps holds:
 *
 * - a Text or Question gets an estimated box (`estimateNodeTextBox`), kept
 *   until a page measures the node;
 * - a Note this write created with an automatic height is given the default
 *   fixed height instead, and scrolls. Nothing headless can lay a Note out,
 *   and a height that grows the first time someone opens the Space is how
 *   the Note would end up on top of its neighbours.
 *
 * A Note that existed before and had its body rewritten is left alone — its
 * height mode is not this write's to change — and is named as unmeasured.
 */

import { findNodeOverlaps, type NodeOverlap } from '@huabu/shared';
import {
  autoHeightKey,
  estimateNodeTextBox,
  estimatedSizeKey,
  getHeightPolicy,
  getNodeDefaultSize,
  getNodeSize,
  measuredSizeKey,
  pdfNoteIds,
  resolveHeightMode,
  type CanvasNode,
} from '@huabu/shared/canvas-engine';

import {
  executeOnServerAlreadyLocked,
  hydrateCanvasNodes,
} from './canvas-executor.js';
import { buildSpatialBundle } from './canvas-spatial.js';
import { hasCanvasPages } from './canvas-sync.js';
import { nodeLabel } from './node-prompt.js';
import { withCanvasMutex } from './write-coordinator.js';
import { getLogger } from '../../utils/logger.js';
import { space } from '../storage/index.js';

import type { ExecuteOutcome } from './execute-outcome.js';
import type { CanvasFile } from '../storage/index.js';
import type { CanvasCommand, CanvasNodeId } from '@huabu/shared';

const log = getLogger('canvas.placement');

/**
 * How long a report waits for a page to measure the nodes it placed: a base,
 * plus a little for each node waited for, up to a ceiling.
 *
 * The wait ends as soon as every node is measured, so the limit costs time
 * only when a listening page fails to measure — a throttled background tab,
 * say. It is therefore set well above what measuring takes. On a desktop
 * page with the server on the same machine, one request's nodes were all
 * measured after:
 *
 *   auto-height Notes   1: 1.3 s   6: 2.0 s   24: 2.4 s   60: 3.3 s
 *   Texts               1: 1.4 s  12: 0.7 s   24: 0.6 s
 *
 * A remote server adds two network legs to each of those (the node out to
 * the page, the measurement back), which is what the margin is for.
 */
export const PLACEMENT_MEASURE_WAIT_MS = 5000;
export const PLACEMENT_MEASURE_WAIT_PER_NODE_MS = 100;
export const PLACEMENT_MEASURE_WAIT_MAX_MS = 15000;

/** The wait limit for a request with `nodeCount` nodes to measure. */
export function placementMeasureWaitMs(nodeCount: number): number {
  return Math.min(
    PLACEMENT_MEASURE_WAIT_MAX_MS,
    PLACEMENT_MEASURE_WAIT_MS +
      Math.max(0, nodeCount - 1) * PLACEMENT_MEASURE_WAIT_PER_NODE_MS,
  );
}

const PLACEMENT_MEASURE_POLL_MS = 200;

export interface PlacementReport {
  /** Placed nodes that now cover a sibling. Absent when none does. */
  overlaps?: NodeOverlap[];
  /** More nodes overlap than `overlaps` lists. */
  overlapsTruncated?: true;
  /**
   * Text and Question nodes no page measured, whose box is an estimate.
   * `overlaps` is computed with it.
   */
  estimated?: string[];
  /**
   * Notes created with an automatic height that no page measured, and that
   * were given a fixed height instead.
   */
  fixedHeight?: string[];
  /**
   * Placed nodes whose height follows their content, was not measured and
   * could not be settled: their stored height describes earlier content, so
   * `overlaps` may miss what they cover.
   */
  unmeasured?: string[];
}

export interface PlacementReportOptions {
  /**
   * Wait for a page to measure. False for a repeated request: the write
   * happened earlier, and what was going to be measured has been. Without a
   * page listening to the Space there is nobody to wait for, so the report
   * does not wait either way.
   */
  wait?: boolean;
  /**
   * Settle heights no page measured (see the file comment). False for a
   * repeated request, which reports and changes nothing.
   */
  settle?: boolean;
  /** Nodes the write created; only their Notes may be given a fixed height. */
  createdNodeIds?: readonly string[];
  /** Parameters for tests. */
  waitMs?: number;
  pollMs?: number;
}

/** The measurement a node is waiting for: where it is stored, and its key. */
interface AwaitedMeasurement {
  nodeId: string;
  field: 'autoHeight' | 'measuredSize';
  key: string;
  /** The key of the measurement the node held when the report began. */
  storedKey: string | undefined;
}

function nodesOf(canvas: CanvasFile): CanvasNode[] {
  return (canvas.state.nodes ?? []) as CanvasNode[];
}

function storedKeyOf(
  node: CanvasNode,
  field: AwaitedMeasurement['field'],
): string | undefined {
  const measuredFor = hintOf(node, field)?.measuredFor;
  return typeof measuredFor === 'string' ? measuredFor : undefined;
}

function hintOf(
  node: CanvasNode,
  field: AwaitedMeasurement['field'],
): { measuredFor?: unknown; provisional?: unknown } | undefined {
  return (node.data as Record<string, unknown> | undefined)?.[field] as
    | { measuredFor?: unknown; provisional?: unknown }
    | undefined;
}

function isMeasured(
  node: CanvasNode | undefined,
  awaited: AwaitedMeasurement,
): boolean {
  // Deleted meanwhile: nothing left to measure.
  if (!node) return true;
  const hint = hintOf(node, awaited.field);
  return hint?.measuredFor === awaited.key && hint.provisional !== true;
}

/**
 * Whether waiting for `awaited` has anything left to wait for, judged from
 * the stored node alone. Besides the measurement arriving, the wait is over
 * when the node stopped being content-sized (a user pinned the Note), or
 * when a page measured it under another key: the node was edited meanwhile
 * and what the page reported describes it as it is now.
 */
function isSettledWithoutUs(
  node: CanvasNode | undefined,
  awaited: AwaitedMeasurement,
): boolean {
  if (isMeasured(node, awaited)) return true;
  if (!node) return true;
  if (awaited.field === 'autoHeight' && resolveHeightMode(node) !== 'auto')
    return true;
  // A provisional measurement settles nothing: the node is still changing
  // (an image decoding), under whichever key it was taken.
  const hint = hintOf(node, awaited.field);
  const measuredFor = hint?.measuredFor;
  return (
    typeof measuredFor === 'string' &&
    hint?.provisional !== true &&
    measuredFor !== awaited.key &&
    measuredFor !== awaited.storedKey &&
    !measuredFor.startsWith('estimate:')
  );
}

/**
 * The measurements the placed nodes still lack. Their keys name content, so
 * the nodes are hydrated; later checks compare the stored key only.
 */
async function awaitedMeasurements(
  canvasId: string,
  nodes: readonly CanvasNode[],
  placed: ReadonlySet<string>,
): Promise<AwaitedMeasurement[]> {
  const sized = nodes.filter((node) => {
    if (!placed.has(node.id) || node.hidden) return false;
    const kind = getHeightPolicy(node.type).kind;
    return (
      kind === 'content' ||
      (kind === 'toggleable' && resolveHeightMode(node) === 'auto')
    );
  });
  if (sized.length === 0) return [];
  const records = await space(canvasId).nodes.readMany(
    sized.map((node) => node.id),
  );
  return hydrateCanvasNodes(records, sized)
    .map((node): AwaitedMeasurement => {
      const content = getHeightPolicy(node.type).kind === 'content';
      return {
        nodeId: node.id,
        field: content ? 'measuredSize' : 'autoHeight',
        key: content ? measuredSizeKey(node) : autoHeightKey(node),
        storedKey: storedKeyOf(node, content ? 'measuredSize' : 'autoHeight'),
      };
    })
    .filter(
      (awaited) =>
        !isMeasured(
          nodes.find((node) => node.id === awaited.nodeId),
          awaited,
        ),
    );
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface SettledHeights {
  estimated: string[];
  fixedHeight: string[];
  unmeasured: string[];
  /** The Space was written to. */
  wrote: boolean;
}

/**
 * Give the nodes in `awaited` a height that can be relied on, where one can
 * be had without a page (see the file comment), and sort them by what
 * became of them.
 *
 * The decision and the write happen under the Space's write lock, against
 * the Space as it is then. The wait before this ran for seconds; in that
 * time a user may have pinned the Note, rewritten the node, or a page may
 * have measured it after all, and none of those may be overwritten.
 */
async function settleHeights(
  canvasId: string,
  awaited: readonly AwaitedMeasurement[],
  options: PlacementReportOptions,
): Promise<SettledHeights> {
  const settled: SettledHeights = {
    estimated: [],
    fixedHeight: [],
    unmeasured: [],
    wrote: false,
  };
  if (awaited.length === 0) return settled;
  const created = new Set(options.createdNodeIds ?? []);

  return withCanvasMutex(canvasId, async () => {
    const handle = space(canvasId);
    const canvas = await handle.read();
    if (!canvas) return settled;
    const stored = new Map(nodesOf(canvas).map((node) => [node.id, node]));
    const present = awaited.flatMap((entry) => {
      const node = stored.get(entry.nodeId);
      return node ? [node] : [];
    });
    const current = new Map(
      hydrateCanvasNodes(
        await handle.nodes.readMany(present.map((node) => node.id)),
        present,
      ).map((node) => [node.id, node]),
    );

    const estimates: Extract<
      CanvasCommand,
      { type: 'APPLY_MEASURED_SIZE' }
    >['items'] = [];
    const fixed: Extract<
      CanvasCommand,
      { type: 'SET_NODE_GEOMETRY' }
    >['items'] = [];

    for (const entry of awaited) {
      const node = current.get(entry.nodeId);
      if (!node) continue;
      // Measured after all, as the node is now — which need not be as it was
      // when the report began: nothing to settle.
      const currentKey =
        entry.field === 'measuredSize'
          ? measuredSizeKey(node)
          : autoHeightKey(node);
      if (isMeasured(node, { ...entry, key: currentKey })) continue;

      if (entry.field === 'measuredSize') {
        const box =
          measuredSizeKey(node) === entry.key
            ? estimateNodeTextBox(node)
            : undefined;
        const hint = (node.data as Record<string, unknown> | undefined)?.[
          'measuredSize'
        ] as
          | { measuredFor?: unknown; width?: unknown; height?: unknown }
          | undefined;
        if (!box) {
          // Not a Text or Question, or rewritten since the report began.
          settled.unmeasured.push(entry.nodeId);
        } else if (
          hint?.measuredFor === estimatedSizeKey(node) &&
          hint.width === box.width &&
          hint.height === box.height
        ) {
          // Estimated by an earlier report, and the estimate still stands.
          // The key does not name the font or a Question's label, so the
          // box is compared: a change to either gives another estimate.
          settled.estimated.push(entry.nodeId);
        } else if (options.settle === false) {
          settled.unmeasured.push(entry.nodeId);
        } else {
          settled.estimated.push(entry.nodeId);
          estimates.push({
            nodeId: entry.nodeId as CanvasNodeId,
            width: box.width,
            height: box.height,
            measuredFor: entry.key,
            estimated: true,
          });
        }
        continue;
      }

      // A user pinned the Note meanwhile: its height is theirs now.
      if (resolveHeightMode(node) !== 'auto') continue;
      const width = (node.style as { width?: unknown } | undefined)?.width;
      if (
        options.settle === false ||
        !created.has(entry.nodeId) ||
        typeof width !== 'number' ||
        autoHeightKey(node) !== entry.key
      ) {
        settled.unmeasured.push(entry.nodeId);
        continue;
      }
      settled.fixedHeight.push(entry.nodeId);
      fixed.push({
        nodeId: entry.nodeId as CanvasNodeId,
        size: { width, height: getNodeDefaultSize('note').height },
      });
    }

    const commands: CanvasCommand[] = [
      ...(estimates.length > 0
        ? [{ type: 'APPLY_MEASURED_SIZE' as const, items: estimates }]
        : []),
      ...(fixed.length > 0
        ? [{ type: 'SET_NODE_GEOMETRY' as const, items: fixed }]
        : []),
    ];
    if (commands.length > 0) {
      await executeOnServerAlreadyLocked({
        canvasId,
        commands,
        originator: { source: 'system' },
      });
      settled.wrote = true;
    }
    return settled;
  });
}

/**
 * Report on the nodes a write placed, as the Space holds them now.
 *
 * @param placedNodeIds the nodes whose box the write set or may have
 *   changed (`ExecuteOutcome.placedNodeIds`).
 */
export async function placementReport(
  canvasId: string,
  placedNodeIds: readonly string[] | undefined,
  options: PlacementReportOptions = {},
): Promise<PlacementReport> {
  return (await readPlacement(canvasId, placedNodeIds, options)).report;
}

/** A placement report, with the boxes the placed nodes have now. */
export interface Placement {
  report: PlacementReport;
  /**
   * Current box of each placed node that has one. A request's per-command
   * results state sizes as the write left them; these are the sizes after
   * measuring or settling, which is what the report was computed from.
   */
  sizes: ReadonlyMap<string, { width: number; height: number }>;
}

const NO_PLACEMENT: Placement = { report: {}, sizes: new Map() };

async function readPlacement(
  canvasId: string,
  placedNodeIds: readonly string[] | undefined,
  options: PlacementReportOptions,
): Promise<Placement> {
  if (!placedNodeIds || placedNodeIds.length === 0) return NO_PLACEMENT;
  const handle = space(canvasId);
  let canvas = await handle.read();
  if (!canvas) return NO_PLACEMENT;
  const placed = new Set(placedNodeIds);

  const awaited = await awaitedMeasurements(canvasId, nodesOf(canvas), placed);
  // A node that already holds an estimate of what it shows now is not waited
  // for. A page reports a box when rendering the node changes its size, and
  // an estimate that matches what the page renders changes nothing: the
  // measurement the wait would be for never comes.
  const alreadyEstimated = awaited.filter(
    (entry) => entry.storedKey === `estimate:${entry.key}`,
  );
  let waitedFor = awaited.filter((entry) => !alreadyEstimated.includes(entry));
  if (
    options.wait !== false &&
    waitedFor.length > 0 &&
    hasCanvasPages(canvasId)
  ) {
    const pollMs = options.pollMs ?? PLACEMENT_MEASURE_POLL_MS;
    const deadline =
      Date.now() + (options.waitMs ?? placementMeasureWaitMs(waitedFor.length));
    while (waitedFor.length > 0 && Date.now() < deadline) {
      await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
      const next = await handle.read();
      if (!next) return NO_PLACEMENT;
      canvas = next;
      const byId = new Map(nodesOf(canvas).map((node) => [node.id, node]));
      waitedFor = waitedFor.filter(
        (entry) => !isSettledWithoutUs(byId.get(entry.nodeId), entry),
      );
    }
  }

  // Every node that lacked a measurement goes to settling, not only those
  // still being polled for. Leaving the poll says a measurement arrived; it
  // does not say the measurement describes the node as it is by now, and
  // settling is where that is checked, under the write lock.
  const settled = await settleHeights(canvasId, awaited, options);
  // Settling read the Space again and may have written to it.
  if (awaited.length > 0) {
    const next = await handle.read();
    if (!next) return NO_PLACEMENT;
    canvas = next;
  }

  const nodes = nodesOf(canvas);
  const hidden = pdfNoteIds(nodes);
  const bundle = buildSpatialBundle(canvas);
  // A placed node can move its Frames too: a Hug Frame grows around a Text
  // once the Text is measured or estimated, after the write that placed it.
  const moved = new Set(placed);
  for (const id of placed) {
    let parent = bundle.rawById.get(id)?.parentId;
    while (parent && !moved.has(parent)) {
      moved.add(parent);
      parent = bundle.rawById.get(parent)?.parentId;
    }
  }
  const report = findNodeOverlaps(
    bundle.spatialNodes.filter(
      (node) => !hidden.has(node.id) && !bundle.rawById.get(node.id)?.hidden,
    ),
    moved,
  );

  // Labels live with the node records, not in the stored geometry.
  const named = report.overlaps.flatMap((entry) => [
    entry.nodeId,
    ...entry.overlaps.map((other) => other.nodeId),
  ]);
  const records = named.length > 0 ? await handle.nodes.readMany(named) : null;
  const labelled = <T extends { nodeId: string; label?: string }>(entry: T) => {
    const label = nodeLabel(records?.get(entry.nodeId)?.record ?? null);
    return label ? { ...entry, label } : entry;
  };

  const sizes = new Map<string, { width: number; height: number }>();
  for (const node of nodes) {
    if (!placed.has(node.id)) continue;
    const size = getNodeSize(node);
    if (size.width > 0 && size.height > 0) sizes.set(node.id, size);
  }

  return {
    sizes,
    report: {
      ...(report.overlaps.length > 0
        ? {
            overlaps: report.overlaps.map((entry) => ({
              ...labelled(entry),
              overlaps: entry.overlaps.map(labelled),
            })),
          }
        : {}),
      ...(report.truncated ? { overlapsTruncated: true as const } : {}),
      ...(settled.estimated.length > 0 ? { estimated: settled.estimated } : {}),
      ...(settled.fixedHeight.length > 0
        ? { fixedHeight: settled.fixedHeight }
        : {}),
      ...(settled.unmeasured.length > 0
        ? { unmeasured: settled.unmeasured }
        : {}),
    },
  };
}

/** The placement of the nodes the request `outcome` records placed. */
export function placementOf(
  canvasId: string,
  outcome: Pick<ExecuteOutcome, 'placedNodeIds' | 'results'>,
  options: Omit<PlacementReportOptions, 'createdNodeIds'> = {},
): Promise<Placement> {
  // The write this reports on is committed. Whatever goes wrong here — the
  // Workspace switched during the wait, storage failed — the caller is owed
  // its result, without the report.
  return readPlacement(canvasId, outcome.placedNodeIds, {
    ...options,
    createdNodeIds: outcome.results.flatMap((result) =>
      result.type === 'CREATE_NODES'
        ? (result.nodes ?? []).map((node) => node.nodeId)
        : [],
    ),
  }).catch((error: unknown) => {
    log.warn({ err: error, canvasId }, 'Placement report failed');
    return NO_PLACEMENT;
  });
}

/**
 * Per-command results with the sizes of `placement` in place of the ones the
 * write recorded, so a response states one size for a node, the one its
 * report was computed from.
 */
export function withPlacedSizes<
  R extends {
    nodes?: Array<{ nodeId: string; width: number; height: number }>;
  },
>(results: readonly R[], placement: Placement): R[] {
  return results.map((result) =>
    result.nodes
      ? {
          ...result,
          nodes: result.nodes.map((node) => ({
            ...node,
            ...placement.sizes.get(node.nodeId),
          })),
        }
      : result,
  );
}
