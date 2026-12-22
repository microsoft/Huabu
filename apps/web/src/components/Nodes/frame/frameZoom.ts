// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { getNodeSize, indexById } from '@huabu/shared/canvas-engine';

import { FRAME_DESIGN_CONFIG, frameVisualMetricsForSize } from './frameDesign';
import {
  getFrameHeaderMetrics,
  outsideHeadingHeight,
  type FrameHeaderMetrics,
  type HeadingSpan,
} from './frameHeaderMetrics';
import {
  FAR_TITLE_TYPOGRAPHY,
  MIN_TITLE_FONT,
  farLabelContentBox,
  screenTitleFont,
} from '../design/farZoomDesign';
import { NODE_TYPOGRAPHY } from '../design/nodeTypography';

import type { Node } from '@xyflow/react';

export const FRAME_ZOOM_THRESHOLDS = {
  enter: 0.1,
  exit: 0.12,
  fitRecoveryMargin: 2,
} as const;

export type FrameStage = 'overview' | 'expanded';
const RETAIN = 0.85;

const previewInset = 9;
// Reserve eight full-width glyphs and one line, independent of title length.
const titleBudget = {
  width: 8 * MIN_TITLE_FONT + 2 * previewInset,
  height:
    Math.ceil(MIN_TITLE_FONT * NODE_TYPOGRAPHY.title.lineHeight) +
    2 * previewInset,
};

function titleFitZoom(item: Node) {
  const size = getNodeSize(item);
  return Math.max(
    titleBudget.width / size.width,
    titleBudget.height / size.height,
  );
}

export function overviewTextBox(
  width: number,
  height: number,
  lineHeight: number,
) {
  const inline = Math.min(
    16,
    width * 0.12,
    Math.max(0, (width - (lineHeight - 4)) / 2),
  );
  return farLabelContentBox(
    width,
    height,
    inline,
    Math.min(12, height * 0.12),
    lineHeight,
  );
}

export function frameRegionContentBox(
  screenHeight: number,
  zoom: number,
  header: FrameHeaderMetrics,
  lineHeight: number,
) {
  return farLabelContentBox(
    header.maxWidth * zoom,
    screenHeight - (header.top + FRAME_DESIGN_CONFIG.header.edgeInset) * zoom,
    0,
    0,
    lineHeight,
  );
}

/** Screen-space region budgets shared by production and the design playground. */
export function farFrameRegionPresentation(
  width: number,
  height: number,
  zoom: number,
  previousActive = false,
  headerMetrics?: FrameHeaderMetrics,
) {
  const thresholds = FRAME_ZOOM_THRESHOLDS;
  const active = zoom < (previousActive ? thresholds.exit : thresholds.enter);
  const fontSize: number = FAR_TITLE_TYPOGRAPHY.labelFont;
  const lineHeight: number = FAR_TITLE_TYPOGRAPHY.labelLine;
  const fitInset = 10;
  const maxWidth = Math.max(0, width - fitInset * 2);
  const lines = Math.max(
    0,
    Math.floor((height - fitInset * 2 - 4 * 2) / lineHeight),
  );
  const visual = frameVisualMetricsForSize(width / zoom, height / zoom);
  const header =
    headerMetrics ??
    getFrameHeaderMetrics(
      null,
      width / zoom,
      visual.titleFontSize,
      visual.headerInset,
    );
  const box = frameRegionContentBox(height, zoom, header, lineHeight);
  const fallbackFits = box.availableWidth > 0 && box.lines > 0;
  const fits = width >= 28 && height >= 49 && lines > 0 && fallbackFits;
  return {
    active,
    visible: active && fits,
    fallbackVisible: active && fallbackFits,
    fontSize,
    lineHeight,
    maxWidth,
    screenWidth: width,
    screenHeight: height,
    lines,
  };
}

export interface FrameZoomSnapshot {
  headingObstacles: ReadonlyMap<string, readonly HeadingSpan[]>;
  stages: ReadonlyMap<string, FrameStage>;
  active: ReadonlySet<string>;
  visible: ReadonlySet<string>;
  suppressed: ReadonlySet<string>;
  regionByNode: ReadonlyMap<string, string>;
  regionZ: ReadonlyMap<string, number>;
}

export const EMPTY_FRAME_ZOOM: FrameZoomSnapshot = {
  headingObstacles: new Map(),
  stages: new Map(),
  active: new Set(),
  visible: new Set(),
  suppressed: new Set(),
  regionByNode: new Map(),
  regionZ: new Map(),
};

export function prepareFrameLayout(nodes: Node[]) {
  const byId = indexById(nodes);
  const children = new Map<string, Node[]>();
  const contentInsets = new Map<string, number>();
  for (const node of nodes) {
    if (!node.parentId) continue;
    contentInsets.set(
      node.parentId,
      Math.min(contentInsets.get(node.parentId) ?? Infinity, node.position.x),
    );
    if (node.hidden) continue;
    const list = children.get(node.parentId) ?? [];
    list.push(node);
    children.set(node.parentId, list);
  }
  const thresholds = new Map<string, number>();
  function titleZoom(frame: Node, direct: Node[]) {
    const cached = thresholds.get(frame.id);
    if (cached !== undefined) return cached;
    const modules = frame.parentId
      ? []
      : direct.filter((child) => child.type === 'frame');
    const fits = (modules.length ? modules : direct)
      .map(titleFitZoom)
      .sort((a, b) => a - b);
    // Reserve the hysteresis margin on entry so titles still fit on exit.
    const threshold = fits[Math.floor(fits.length / 2)] / RETAIN;
    thresholds.set(frame.id, threshold);
    return threshold;
  }
  function openZoom(frame: Node, viewport: { width: number; height: number }) {
    const direct = children.get(frame.id);
    if (!direct?.length) return 0;
    const size = getNodeSize(frame);
    const viewportZoom = Math.min(
      viewport.width / size.width,
      viewport.height / size.height,
    );
    return Math.min(viewportZoom * RETAIN, titleZoom(frame, direct));
  }
  return { byId, children, contentInsets, openZoom };
}

/** Only cross closed boundaries. Already exposed ancestors may be in the retention band. */
export function frameRevealZoom(
  nodes: Node[],
  targetIds: readonly string[],
  viewport: { width: number; height: number },
) {
  const { byId, openZoom } = prepareFrameLayout(nodes);
  let zoom = 0;
  const visited = new Set<string>();
  for (const id of targetIds) {
    let child = byId.get(id);
    while (
      child?.parentId &&
      child.domAttributes?.inert &&
      !visited.has(child.id)
    ) {
      visited.add(child.id);
      const parent = byId.get(child.parentId);
      if (!parent || parent.type !== 'frame') break;
      zoom = Math.max(zoom, openZoom(parent, viewport));
      child = parent;
    }
  }
  return zoom;
}

/** Replace covered selections with their visible owner, never individual hidden children. */
export function frameSelectionChanges(
  nodes: readonly Node[],
  strokeIds: readonly string[],
  { suppressed, regionByNode }: FrameZoomSnapshot,
  previouslyCovered?: ReadonlySet<string>,
) {
  // A link can select a hidden target before its camera animation opens every ancestor.
  const covered = nodes.filter(
    (node) =>
      node.selected &&
      suppressed.has(node.id) &&
      !previouslyCovered?.has(node.id),
  );
  const hiddenInk = strokeIds.filter((id) => suppressed.has(id));
  const owners = new Set(
    [...covered.map((node) => node.id), ...hiddenInk].map((id) =>
      regionByNode.get(id),
    ),
  );
  const changes = covered.map(({ id }) => ({
    id,
    type: 'select' as const,
    selected: false,
  }));
  if (owners.size) {
    for (const node of nodes) {
      if (
        owners.has(node.id) &&
        !node.selected &&
        !node.hidden &&
        node.selectable !== false
      )
        changes.push({ id: node.id, type: 'select', selected: true });
    }
  }
  return { changes, clearLasso: hiddenInk.length > 0 || covered.length > 0 };
}

/** Resolve the deepest readable regions, promoting unfit branches to a fitting ancestor. */
export function resolveFrameZoom(
  nodes: Node[],
  zoom: number,
  previous: FrameZoomSnapshot = EMPTY_FRAME_ZOOM,
  viewport?: {
    width: number;
    height: number;
  },
  layout = prepareFrameLayout(nodes),
): FrameZoomSnapshot {
  const { byId, children, contentInsets, openZoom } = layout;
  const active = new Set<string>();
  const candidates = new Set<string>();
  const groupStages = new Map<string, FrameStage>();
  const headingObstacles = new Map<string, readonly HeadingSpan[]>();
  const measured = viewport && viewport.width > 0 && viewport.height > 0;
  if (measured) {
    const clearance = outsideHeadingHeight(zoom, screenTitleFont(zoom));
    const obstacles = clearance
      ? nodes
          .filter((node) => !node.parentId && !node.hidden)
          .map((node) => ({
            id: node.id,
            ...node.position,
            ...getNodeSize(node),
          }))
      : [];
    const pending = nodes.filter(
      (node) =>
        node.type === 'frame' &&
        (!node.parentId || byId.get(node.parentId)?.type !== 'frame'),
    );
    // Visit only the exposed frontier, independent of document order.
    for (const frame of pending) {
      const id = frame.id;
      if (frame.hidden || frame.data.contentMissing) continue;
      const direct = children.get(id) ?? [];
      const size = getNodeSize(frame);
      const wasOpen = previous.stages.get(id) === 'expanded';
      const retention = wasOpen ? RETAIN : 1;
      if (zoom < openZoom(frame, viewport) * retention) {
        groupStages.set(id, 'overview');
        active.add(id);
        candidates.add(id);
        continue;
      }
      groupStages.set(id, 'expanded');
      if (!frame.parentId && clearance) {
        const { x, y } = frame.position;
        const blocked: HeadingSpan[] = [];
        for (const box of obstacles) {
          if (
            box.id !== id &&
            box.x < x + size.width &&
            box.x + box.width > x &&
            box.y < y &&
            box.y + box.height > y - clearance - 4 / zoom
          )
            blocked.push({ left: box.x - x, right: box.x + box.width - x });
        }
        if (blocked.length) {
          const prior = previous.headingObstacles.get(id);
          blocked.sort((a, b) => a.left - b.left);
          headingObstacles.set(
            id,
            prior?.length === blocked.length &&
              prior.every(
                (span, i) =>
                  span.left === blocked[i].left &&
                  span.right === blocked[i].right,
              )
              ? prior
              : blocked,
          );
        }
      }
      for (const child of direct) {
        if (child.type === 'frame') pending.push(child);
      }
    }
  }
  // Until the viewport is measured, use the initial far-zoom fit fallback.
  if (!measured) {
    const fits = new Map<string, boolean>();
    const fallbackFits = new Map<string, boolean>();
    const recovered = new Map<string, boolean>();
    for (const node of nodes) {
      if (node.type !== 'frame' || node.hidden || node.data.contentMissing)
        continue;
      const direct = children.get(node.id);
      if (!direct?.length) continue;
      const size = getNodeSize(node);
      const visual = frameVisualMetricsForSize(size.width, size.height);
      const header = getFrameHeaderMetrics(
        contentInsets.get(node.id) ?? null,
        size.width,
        visual.titleFontSize,
        visual.headerInset,
      );
      const layout = farFrameRegionPresentation(
        size.width * zoom,
        size.height * zoom,
        zoom,
        previous.active.has(node.id),
        header,
      );
      if (layout.active) active.add(node.id);
      fits.set(node.id, layout.visible);
      fallbackFits.set(node.id, layout.fallbackVisible);
      // Recover suppressed inner labels with a little spare space to avoid jitter.
      const margin = previous.suppressed.has(node.id)
        ? FRAME_ZOOM_THRESHOLDS.fitRecoveryMargin
        : 0;
      recovered.set(
        node.id,
        farFrameRegionPresentation(
          size.width * zoom - margin,
          size.height * zoom - margin,
          zoom,
          previous.active.has(node.id),
          header,
        ).visible,
      );
    }
    const demands = new Map<string, boolean>();
    const visiting = new Set<string>();
    const resolveBranch = (id: string): boolean => {
      const cached = demands.get(id);
      if (cached !== undefined) return cached;
      if (!active.has(id) || visiting.has(id)) return false;
      visiting.add(id);
      const childFrames = (children.get(id) ?? []).filter((child) =>
        fits.has(child.id),
      );
      // Visit every branch, even after one fails, so readable siblings remain candidates.
      const childDemands = childFrames.map((child) => resolveBranch(child.id));
      const needsLabel = childFrames.length === 0 || childDemands.some(Boolean);
      let demand = false;
      if (needsLabel) {
        if (recovered.get(id)) candidates.add(id);
        else demand = true;
      }
      visiting.delete(id);
      demands.set(id, demand);
      return demand;
    };
    for (const id of active) resolveBranch(id);
    // If no preferred-fit ancestor can take over, keep a best-effort region
    // rather than leaving the branch blank.
    for (const [id, demand] of demands) {
      if (demand && fallbackFits.get(id)) candidates.add(id);
    }
  }
  const suppressed = new Set<string>();
  const owners = new Map<string, string | undefined>();
  const getOwner = (
    id: string,
    visiting = new Set<string>(),
  ): string | undefined => {
    if (owners.has(id)) return owners.get(id);
    if (visiting.has(id)) return undefined;
    visiting.add(id);
    const parent = byId.get(id)?.parentId;
    const owner =
      parent && byId.has(parent)
        ? (getOwner(parent, visiting) ??
          (candidates.has(parent) ? parent : undefined))
        : undefined;
    owners.set(id, owner);
    return owner;
  };
  const regionZ = new Map<string, number>();
  const regionByNode = new Map<string, string>();
  for (const node of nodes) {
    const owner = getOwner(node.id);
    if (owner) suppressed.add(node.id);
    const region = owner ?? (candidates.has(node.id) ? node.id : undefined);
    if (region) regionByNode.set(node.id, region);
    // CSS z-index requires integers. The viewport portal follows the node layer,
    // so equal-z labels paint after their subtree without covering the next band.
    if (region)
      regionZ.set(
        region,
        Math.max(regionZ.get(region) ?? -Infinity, node.zIndex ?? 0),
      );
  }
  const visible = new Set([...candidates].filter((id) => !suppressed.has(id)));
  return {
    headingObstacles,
    stages: groupStages,
    active,
    visible,
    suppressed,
    regionByNode,
    regionZ,
  };
}
