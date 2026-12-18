// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { resolveAccentCss } from '@/utils/accentColor';

import { FRAME_DESIGN_CONFIG } from './frameDesign';
import { isWhiteAccent } from '../design/accentTokens';
import { FAR_TITLE_TYPOGRAPHY } from '../design/farZoomDesign';

export interface FrameHeaderMetrics {
  left: number;
  top: number;
  height: number;
  fontSize: number;
  maxWidth: number;
}

export function getFrameTitleScale(
  metrics: FrameHeaderMetrics,
  headerInset: number,
  zoom: number,
  nested = false,
): number {
  if (headerInset < metrics.height) return 1;
  const scale = Math.max(
    1,
    FAR_TITLE_TYPOGRAPHY.labelFont / (metrics.fontSize * zoom),
  );
  return nested ? Math.min(scale, headerInset / metrics.height) : scale;
}

export function getFrameTitleMetrics(
  metrics: FrameHeaderMetrics,
  frameWidth: number,
  headerInset: number,
  scale: number,
): FrameHeaderMetrics {
  if (scale === 1) return metrics;

  const { edgeInset, minWidth } = FRAME_DESIGN_CONFIG.header;
  const fontSize = metrics.fontSize * scale;
  const height = metrics.height * scale;
  const extraTitleWidth = 3 * (fontSize - metrics.fontSize);
  const left = Math.min(
    metrics.left,
    Math.max(edgeInset, frameWidth - minWidth - extraTitleWidth),
  );
  return {
    left,
    top: Math.min(metrics.top, headerInset - height),
    height,
    fontSize,
    maxWidth: Math.max(0, frameWidth - left - edgeInset),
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
