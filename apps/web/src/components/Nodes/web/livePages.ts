// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  LOCAL_PAGE_READING_THRESHOLDS,
  MAX_LIVE_LOCAL_PAGES,
} from '@/config/semanticZoom';

import { hasMissingFile } from '../missingFile';

import type { ReactFlowState } from '@xyflow/react';

/**
 * Waits before asking again for a page the Server could not give: a node just
 * created is still being processed, and a request can simply fail.
 */
export const PAGE_RETRY_DELAYS_MS = [2_000, 8_000, 30_000];

const REMOTE_URL_RE = /^https?:\/\//i;

/** A page stored in the Space (a file key or `data:` URI), not a remote site. */
export function isLocalWebSource(src: unknown): boolean {
  return typeof src === 'string' && src !== '' && !REMOTE_URL_RE.test(src);
}

type LookupNode = NonNullable<ReturnType<ReactFlowState['nodeLookup']['get']>>;

export function nodeBoxSize(node: LookupNode | undefined) {
  return {
    width:
      typeof node?.style?.width === 'number'
        ? node.style.width
        : (node?.measured?.width ?? 400),
    height:
      typeof node?.style?.height === 'number'
        ? node.style.height
        : (node?.measured?.height ?? 400),
  };
}

// Stored pages large enough to read as of the last scan. Reading has
// hysteresis: a page that entered it stays until it falls below the exit
// size. This is the one record of it, for every stored page whether or not
// its node is mounted, so what a node shows and what the budget counts can
// never disagree.
let eligible = new Set<string>();

// One scan per viewport and node array, shared by every Web node's selector.
let cachedNodes: ReactFlowState['nodes'] | null = null;
let cachedTransform: ReactFlowState['transform'] | null = null;
let cachedWidth = 0;
let cachedHeight = 0;
let cachedDenied: Set<string> = new Set();

interface Candidate {
  id: string;
  selected: boolean;
  distance: number;
}

/**
 * The pages stored in the Space that go without a live page: those past the
 * budget, farthest from the viewport centre first, the selected one last.
 * Empty while they all fit.
 */
function resolveDenied(state: ReactFlowState): Set<string> {
  const [x, y, zoom] = state.transform;
  const centreX = state.width / 2;
  const centreY = state.height / 2;
  const candidates: Candidate[] = [];
  const nextEligible = new Set<string>();
  for (const [id, node] of state.nodeLookup) {
    // A remote site shows its reader view, a little text that shares one
    // process with every other: it needs no budget, and its size on screen
    // already limits how many can be live at once.
    if (node.type !== 'web' || node.hidden) continue;
    if (!isLocalWebSource(node.data?.src)) continue;
    // A node whose file is missing shows a notice, never a page.
    if (hasMissingFile(node.data ?? {})) continue;
    const position = node.internals?.positionAbsolute;
    if (!position) continue;
    const { width, height } = nodeBoxSize(node);
    const screenWidth = width * zoom;
    const screenHeight = height * zoom;
    // A page counts once it is large enough to enter reading, and from then
    // on until it is too small to stay: one that never entered holds no
    // place it cannot use, and one in the band does not slip the budget.
    // Size alone decides this, as it does each node's own reading history,
    // so a page keeps its standing while it is out of view.
    const held = eligible.has(id);
    const threshold = LOCAL_PAGE_READING_THRESHOLDS;
    if (
      screenWidth < (held ? threshold.exitWidth : threshold.enterWidth) ||
      screenHeight < (held ? threshold.exitHeight : threshold.enterHeight)
    )
      continue;
    nextEligible.add(id);
    const left = position.x * zoom + x;
    const top = position.y * zoom + y;
    if (
      left >= state.width ||
      top >= state.height ||
      left + screenWidth <= 0 ||
      top + screenHeight <= 0
    )
      continue;
    candidates.push({
      id,
      selected: node.selected === true,
      distance: Math.hypot(
        left + screenWidth / 2 - centreX,
        top + screenHeight / 2 - centreY,
      ),
    });
  }
  eligible = nextEligible;
  // The selected page, then those nearest the viewport centre, keep theirs.
  candidates.sort(
    (a, b) =>
      Number(b.selected) - Number(a.selected) ||
      a.distance - b.distance ||
      (a.id < b.id ? -1 : 1),
  );
  return new Set(
    candidates.slice(MAX_LIVE_LOCAL_PAGES).map((candidate) => candidate.id),
  );
}

export interface LivePageStanding {
  /** Large enough on screen to be read, by size alone and with hysteresis. */
  readable: boolean;
  /** Within the live budget; meaningful only for a readable page in view. */
  granted: boolean;
}

/**
 * Where a page stored in the Space stands. It is readable by its size on
 * screen; of the readable pages in view only so many are live, since each
 * holds a frame: the selected one and those nearest the viewport centre keep
 * theirs, and the rest show their still image until they come closer.
 */
export function livePageStanding(
  state: ReactFlowState,
  nodeId: string,
): LivePageStanding {
  if (
    state.nodes !== cachedNodes ||
    state.transform !== cachedTransform ||
    state.width !== cachedWidth ||
    state.height !== cachedHeight
  ) {
    cachedNodes = state.nodes;
    cachedTransform = state.transform;
    cachedWidth = state.width;
    cachedHeight = state.height;
    cachedDenied = resolveDenied(state);
  }
  return {
    readable: eligible.has(nodeId),
    granted: !cachedDenied.has(nodeId),
  };
}

/** Test seam: forget which pages were large enough to read. */
export function resetLivePages(): void {
  eligible = new Set();
  cachedNodes = null;
  cachedTransform = null;
  cachedDenied = new Set();
}
