// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  FAR_ZOOM_DESIGN,
  MIN_BODY_FONT,
  farLabelContentBox,
  type FarZoomDesign,
} from '@/components/Nodes/design/farZoomDesign';
import { NODE_TYPOGRAPHY } from '@/components/Nodes/design/nodeTypography';

/**
 * Semantic Zoom configuration.
 *
 * Viewport zoom selects minimal; screen-space geometry selects reading without
 * changing authored geometry. Minimal text uses fixed screen-pixel design
 * metrics; full/minimal visibility switches immediately with hysteresis.
 */

/** LOD levels — extensible. */
export type ZoomLOD = 'full' | 'minimal';

/**
 * What to render for a given node.
 * 'full' = original component, 'minimal' = fixed screen-size text.
 */
export type LODRenderMode = 'full' | 'minimal';

export type NodePresentationMode = 'minimal' | 'overview' | 'reading';

export const NODE_READING_THRESHOLDS = {
  enterWidth: 560,
  enterHeight: 360,
  exitWidth: 480,
  exitHeight: 300,
} as const;

export type NodeReadingThresholds = Record<
  keyof typeof NODE_READING_THRESHOLDS,
  number
>;

/**
 * A page stored in the Space is a view the Space made, not a site to visit:
 * it stays live at any size at which its content can still be made out.
 */
export const LOCAL_PAGE_READING_THRESHOLDS: NodeReadingThresholds = {
  enterWidth: 120,
  enterHeight: 120,
  exitWidth: 100,
  exitHeight: 100,
};

/**
 * A remote site's reader view lays out at the node's size and scales with the
 * Canvas, so it needs no minimum browser window; it is text, which wants
 * enough of the screen to be read. Kept above the default Web node width, so
 * a link just pasted stays a card at 100%.
 */
export const REMOTE_PAGE_READING_THRESHOLDS: NodeReadingThresholds = {
  enterWidth: 480,
  enterHeight: 320,
  exitWidth: 400,
  exitHeight: 260,
};

/**
 * Live pages stored in the Space that one Canvas viewport keeps mounted at
 * once. They share one process, so each costs little, but each holds a frame
 * and a page's whole DOM. A remote site shows a reader view instead and is
 * not budgeted: its threshold already bounds how many fit on a screen.
 */
export const MAX_LIVE_LOCAL_PAGES = 12;

/** Zoom selects far content; screen dimensions independently gate reading. */
export function resolveNodePresentation(
  zoom: number,
  screenWidth: number,
  screenHeight: number,
  previous: NodePresentationMode = 'overview',
  readingEnabled = true,
  nodeType?: string,
  threshold: NodeReadingThresholds = NODE_READING_THRESHOLDS,
  /** Let screen size alone decide reading, whatever the viewport zoom. */
  readingAtAnyZoom = false,
): NodePresentationMode {
  const reading =
    readingEnabled &&
    (previous === 'reading'
      ? screenWidth >= threshold.exitWidth &&
        screenHeight >= threshold.exitHeight
      : screenWidth >= threshold.enterWidth &&
        screenHeight >= threshold.enterHeight);
  if (reading && readingAtAnyZoom) return 'reading';
  const minimalZoom =
    SEMANTIC_ZOOM_CONFIG.minimalZoomByType[nodeType ?? ''] ??
    SEMANTIC_ZOOM_CONFIG.minimalZoom;
  if (
    zoom < minimalZoom.enter ||
    (previous === 'minimal' && zoom < minimalZoom.exit)
  ) {
    return 'minimal';
  }
  return reading ? 'reading' : 'overview';
}

export interface SemanticZoomConfig {
  /** Enter strictly below enter; restore ordinary content at exit or above. */
  minimalZoom: { enter: number; exit: number };
  minimalZoomByType: Record<string, SemanticZoomConfig['minimalZoom']>;
  /**
   * Per-node-type render mode at each opt-in LOD level. Node types not
   * listed here always render 'full'.
   */
  nodeLOD: Record<string, Partial<Record<ZoomLOD, LODRenderMode>>>;
}

export const NOTE_NATIVE_ZOOM = MIN_BODY_FONT / NODE_TYPOGRAPHY.noteBody.size;

export const SEMANTIC_ZOOM_CONFIG: SemanticZoomConfig = {
  minimalZoom: { enter: 0.25, exit: 0.28 },
  // Video keeps its poster; this band gates playback, not text labels.
  minimalZoomByType: {
    note: { enter: NOTE_NATIVE_ZOOM, exit: NOTE_NATIVE_ZOOM },
    video: { enter: 0.2, exit: 0.24 },
  },

  nodeLOD: {
    // Only heavy node types — all others default to 'full' at every level.
    note: { full: 'full', minimal: 'minimal' },
    pdf: { full: 'full', minimal: 'minimal' },
    web: { full: 'full', minimal: 'minimal' },
    office: { full: 'full', minimal: 'minimal' },
    video: { full: 'full', minimal: 'minimal' },
    // NOTE: `question` is intentionally NOT here. It uses the continuous zoom
    // takeover (V2) instead of the binary boundary: its agent mark slides from
    // the corner to the node centre and the card fades via `NodeTakeoverLayer`
    // / `useNodeTakeover`, driven by a representative-size band rather than this
    // zoom threshold. See proposals/question-node-zoom-lod-avatar.md.
  },
};

/**
 * Fit a far label inside inner screen-space bounds; callers subtract borders.
 * Retention is independent of content visibility and never overrides text fit.
 */
export function resolveFarLabelLayout(
  screenWidth: number,
  screenHeight: number,
  design: FarZoomDesign = FAR_ZOOM_DESIGN,
) {
  const { labelInset, labelLine, labelFont } = design;
  const horizontalInset = Math.min(
    design.labelInsetInline ?? labelInset,
    Math.max(0, (screenWidth - labelFont) / 2),
  );
  const { availableWidth, availableHeight, verticalInset, lines } =
    farLabelContentBox(
      screenWidth,
      screenHeight,
      horizontalInset,
      labelInset,
      labelLine,
    );
  const labelRetained = lines > 0 && availableWidth >= labelFont;
  return {
    availableWidth,
    availableHeight,
    horizontalInset,
    verticalInset,
    lines,
    labelRetained,
  };
}
