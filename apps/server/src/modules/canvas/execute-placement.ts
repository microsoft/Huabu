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
 * report waits that long for the heights it needs and then reads. When no
 * measurement arrives it reports with what is stored and names the nodes
 * whose height it could not trust.
 */

import { findNodeOverlaps, type NodeOverlap } from '@huabu/shared';
import {
  autoHeightKey,
  getHeightPolicy,
  measuredSizeKey,
  pdfNoteIds,
  resolveHeightMode,
  type CanvasNode,
} from '@huabu/shared/canvas-engine';

import { hydrateCanvasNodes } from './canvas-executor.js';
import { buildSpatialBundle } from './canvas-spatial.js';
import { hasCanvasSubscribers } from './canvas-sync.js';
import { nodeLabel } from './node-prompt.js';
import { space } from '../storage/index.js';

import type { CanvasFile } from '../storage/index.js';

/**
 * How long a report waits for a page to measure the nodes it placed.
 *
 * A Text is measured where it is rendered, in well under a second. A Note
 * the page is not looking at is measured by its idle queue, which took
 * about 2.3 s for one Note on a quiet desktop page; the limit leaves room
 * above that. Only a write that a listening page fails to measure — a
 * throttled background tab, say — pays the whole wait.
 */
export const PLACEMENT_MEASURE_WAIT_MS = 4000;
const PLACEMENT_MEASURE_POLL_MS = 200;

export interface PlacementReport {
  /** Placed nodes that now cover a sibling. Absent when none does. */
  overlaps?: NodeOverlap[];
  /** More nodes overlap than `overlaps` lists. */
  overlapsTruncated?: true;
  /**
   * Placed nodes whose height follows their content and was not measured in
   * time: their stored height is a placeholder or describes earlier content,
   * so `overlaps` may miss what they cover.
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
  /** Parameters for tests. */
  waitMs?: number;
  pollMs?: number;
}

/** The measurement a node is waiting for: where it is stored, and its key. */
interface AwaitedMeasurement {
  nodeId: string;
  field: 'autoHeight' | 'measuredSize';
  key: string;
}

function nodesOf(canvas: CanvasFile): CanvasNode[] {
  return (canvas.state.nodes ?? []) as CanvasNode[];
}

function isMeasured(
  node: CanvasNode | undefined,
  awaited: AwaitedMeasurement,
): boolean {
  // Deleted meanwhile: nothing left to measure.
  if (!node) return true;
  const hint = (node.data as Record<string, unknown> | undefined)?.[
    awaited.field
  ] as { measuredFor?: unknown; provisional?: unknown } | undefined;
  return hint?.measuredFor === awaited.key && hint.provisional !== true;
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
  if (!placedNodeIds || placedNodeIds.length === 0) return {};
  const handle = space(canvasId);
  let canvas = await handle.read();
  if (!canvas) return {};
  const placed = new Set(placedNodeIds);

  let awaited = await awaitedMeasurements(canvasId, nodesOf(canvas), placed);
  if (
    options.wait !== false &&
    awaited.length > 0 &&
    hasCanvasSubscribers(canvasId)
  ) {
    const pollMs = options.pollMs ?? PLACEMENT_MEASURE_POLL_MS;
    const deadline = Date.now() + (options.waitMs ?? PLACEMENT_MEASURE_WAIT_MS);
    while (awaited.length > 0 && Date.now() < deadline) {
      await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
      const next = await handle.read();
      if (!next) return {};
      canvas = next;
      const byId = new Map(nodesOf(canvas).map((node) => [node.id, node]));
      awaited = awaited.filter(
        (entry) => !isMeasured(byId.get(entry.nodeId), entry),
      );
    }
  }

  const nodes = nodesOf(canvas);
  const hidden = pdfNoteIds(nodes);
  const bundle = buildSpatialBundle(canvas);
  const report = findNodeOverlaps(
    bundle.spatialNodes.filter(
      (node) => !hidden.has(node.id) && !bundle.rawById.get(node.id)?.hidden,
    ),
    placed,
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

  return {
    ...(report.overlaps.length > 0
      ? {
          overlaps: report.overlaps.map((entry) => ({
            ...labelled(entry),
            overlaps: entry.overlaps.map(labelled),
          })),
        }
      : {}),
    ...(report.truncated ? { overlapsTruncated: true as const } : {}),
    ...(awaited.length > 0
      ? { unmeasured: awaited.map((entry) => entry.nodeId) }
      : {}),
  };
}
