// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { FRAME_LAYOUT_CONFIG } from '@huabu/shared/canvas-engine';

import { resolveAccentCss } from '@/utils/accentColor';

import { FRAME_DESIGN_CONFIG } from './frameDesign';
import { isWhiteAccent } from '../design/accentTokens';

export interface FrameHeaderMetrics {
  left: number;
  top: number;
  height: number;
  fontSize: number;
  maxWidth: number;
}

export type HeadingSpan = { left: number; right: number };

/** Obstacles are sorted and relative to the Frame. Prefer the original anchor. */
export function placeOutsideHeading(
  metrics: FrameHeaderMetrics,
  obstacles: readonly HeadingSpan[],
  textWidth: number,
  zoom: number,
): FrameHeaderMetrics | null {
  const config = FRAME_DESIGN_CONFIG.header;
  const gap = Math.max(config.minGap, metrics.height * config.gapRatio);
  const needed = Math.min(
    metrics.maxWidth,
    metrics.height * config.markerSizeRatio + gap + Math.ceil(textWidth) / zoom,
  );
  const margin = 4 / zoom;
  const end = metrics.left + metrics.maxWidth;
  let start: number = config.edgeInset;
  let best: FrameHeaderMetrics | null = null;
  let distance = Infinity;
  for (let i = 0; i <= obstacles.length; i++) {
    const obstacle = obstacles[i];
    const right = obstacle ? Math.min(end, obstacle.left - margin) : end;
    if (right - start >= needed) {
      const left = Math.max(start, Math.min(metrics.left, right - needed));
      const offset = Math.abs(left - metrics.left);
      if (offset < distance) {
        best = { ...metrics, left, maxWidth: right - left };
        if (!offset) return best;
        distance = offset;
      }
    }
    if (obstacle) start = Math.max(start, obstacle.right + margin);
  }
  return best;
}

export function outsideHeadingHeight(zoom: number, screenFont: number) {
  const height = screenFont * FRAME_DESIGN_CONFIG.header.lineHeight;
  return FRAME_LAYOUT_CONFIG.metrics.headerInset * zoom < height + 8
    ? (height + 6) / zoom
    : 0;
}

/** Keep the first child row clear without changing the Frame or its children. */
export function mapHeaderMetrics(
  metrics: FrameHeaderMetrics,
  zoom: number,
  screenFont: number,
  outer = false,
): FrameHeaderMetrics {
  if (zoom <= 0) return metrics;
  const fontSize = screenFont / zoom;
  const height = fontSize * FRAME_DESIGN_CONFIG.header.lineHeight;
  const band = FRAME_LAYOUT_CONFIG.metrics.headerInset;
  // A root heading can clear the whole edge; nested headings share row gaps.
  const outside = outer ? outsideHeadingHeight(zoom, screenFont) : 0;
  return {
    ...metrics,
    fontSize,
    height,
    top: outside
      ? -outside
      : Math.min((band - height) / 2, band - height - 2 / zoom),
  };
}

export function getFrameAccentMarkerColor(accent: string | null): string {
  return !accent || isWhiteAccent(accent)
    ? 'var(--fg-muted)'
    : (resolveAccentCss(accent) ?? accent);
}

/**
 * Positions the title row within the current responsive header region without
 * changing its responsive font size or following child movement.
 */
export function getFrameHeaderMetrics(
  contentInsetX: number | null,
  frameWidth: number,
  desiredFontSize: number,
  responsiveHeaderInset: number,
): FrameHeaderMetrics {
  const config = FRAME_DESIGN_CONFIG.header;
  const desiredLeft =
    contentInsetX !== null && Number.isFinite(contentInsetX)
      ? Math.max(0, contentInsetX)
      : config.fallbackInsetX;
  const fontSize = Math.round(Math.max(config.minFontSize, desiredFontSize));
  const height = Math.round(fontSize * config.lineHeight);
  const left = Math.min(
    Math.max(config.edgeInset, desiredLeft),
    Math.max(config.edgeInset, frameWidth - config.minWidth),
  );

  return {
    left,
    top: Math.round(
      Math.max(config.verticalPadding, (responsiveHeaderInset - height) / 2),
    ),
    height,
    fontSize,
    maxWidth: Math.max(config.minWidth, frameWidth - left - config.edgeInset),
  };
}
