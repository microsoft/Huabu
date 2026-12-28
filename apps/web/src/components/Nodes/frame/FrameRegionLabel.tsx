// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useInternalNode, useStore, ViewportPortal } from '@xyflow/react';
import { memo, useMemo, type ReactNode } from 'react';

import {
  getNodeSize,
  type MarkdownExcerptRow,
} from '@huabu/shared/canvas-engine';

import { FONT_FAMILY_CSS } from '@/utils/node/nodeFontConfig';
import { buildFontStr, measureSingleLine } from '@/utils/node/textMeasure';

import { frameVisualMetricsForSize, FRAME_DESIGN_CONFIG } from './frameDesign';
import { mapHeaderMetrics, placeOutsideHeading } from './frameHeaderMetrics';
import {
  useFrameHeadingObstacles,
  useFrameRole,
  useFrameRegionVisible,
  useFrameRegionZ,
  useFrameSuppressed,
} from './FrameZoomContext';
import { LayerLabel } from './LayerPriority';
import { useFrameBackground } from './useFrameBackground';
import { isWhiteAccent } from '../design/accentTokens';
import { CardOutline } from '../design/CardOutline';
import { screenTitleFont } from '../design/farZoomDesign';
import { canvasRadius } from '../design/nodeDesign';
import { useZoomFade, zoomFadeStyle } from '../semanticZoom/useZoomFade';

import type { FrameHeaderMetrics } from './frameHeaderMetrics';

/** Header lifecycle stays mounted; only a visible replacement hides it. */
export function FrameZoomHeader({
  id,
  title,
  metrics,
  emptyHeight,
  children,
}: {
  id: string;
  title: string;
  metrics: FrameHeaderMetrics;
  emptyHeight?: number;
  children: (metrics: FrameHeaderMetrics) => ReactNode;
}) {
  const visible = useFrameRegionVisible(id);
  const suppressed = useFrameSuppressed(id);
  const role = useFrameRole(id);
  const obstacles = useFrameHeadingObstacles(id);
  const outer = useStore((state) => !state.nodeLookup.get(id)?.parentId);
  const paintedRole = useZoomFade(visible || suppressed ? null : role);
  const zoom = useStore((state) =>
    paintedRole === null ? 1 : state.transform[2],
  );
  const screenFont = screenTitleFont(zoom);
  const readable = mapHeaderMetrics(metrics, zoom, screenFont, outer);
  const needsCheck = !!obstacles && readable.top < 0;
  const textWidth = useMemo(
    () =>
      needsCheck
        ? measureSingleLine(
            title,
            buildFontStr(screenFont, FONT_FAMILY_CSS.default, '600', 'normal'),
          )
        : undefined,
    [needsCheck, title, screenFont],
  );
  const placement =
    readable.top < 0 &&
    emptyHeight !== undefined &&
    emptyHeight >= readable.height &&
    readable.maxWidth >= 2 * readable.fontSize
      ? {
          ...readable,
          top: Math.min(2 / zoom, (emptyHeight - readable.height) / 2),
        }
      : obstacles && needsCheck
        ? placeOutsideHeading(readable, obstacles, textWidth ?? Infinity, zoom)
        : readable;
  const hidden =
    visible || suppressed || !placement || (!outer && placement.top < 0);
  return (
    <div
      data-frame-header=""
      className={`pointer-events-none absolute inset-0 ${paintedRole === 'ancestor' ? 'text-fg-muted' : ''}`}
      inert={hidden || undefined}
      aria-hidden={hidden || undefined}
      style={{
        ...zoomFadeStyle,
        visibility: hidden ? 'hidden' : undefined,
        opacity: hidden ? 0 : 1,
      }}
    >
      {children(placement ?? readable)}
    </div>
  );
}

/** Portal above sibling child shells, at this Frame's stacking level. */
export const FrameRegionOverlay = memo(function FrameRegionOverlay({
  id,
  title,
  childCount,
  summary,
  intro,
  accent,
}: {
  id: string;
  title: string;
  childCount: number;
  summary: string;
  intro?: readonly MarkdownExcerptRow[];
  accent: string | null;
}) {
  const visible = useFrameRegionVisible(id);
  const zIndex = useFrameRegionZ(id);
  const paintedZ = useZoomFade(visible ? zIndex : null);
  const backgroundColor = useFrameBackground(id, accent);
  const node = useInternalNode(id);
  const zoom = useStore((state) =>
    paintedZ !== null ? state.transform[2] : 1,
  );
  if (paintedZ === null || !node) return null;
  const size = getNodeSize(node);
  const position = node.internals.positionAbsolute;
  const radius = canvasRadius(
    frameVisualMetricsForSize(size.width, size.height).borderRadius,
    zoom,
  );
  return (
    <ViewportPortal>
      <div
        data-frame-region-owner={id}
        aria-hidden={!visible}
        className="pointer-events-none absolute"
        style={{
          ...zoomFadeStyle,
          left: position.x,
          top: position.y,
          width: size.width,
          height: size.height,
          zIndex: paintedZ,
        }}
      >
        <div
          data-frame-region-veil=""
          aria-hidden="true"
          className="bg-surface pointer-events-none absolute inset-0 overflow-hidden"
          style={{ borderRadius: radius }}
        >
          <div
            className="absolute inset-0 rounded-[inherit]"
            style={{ backgroundColor }}
          />
          {isWhiteAccent(
            accent || FRAME_DESIGN_CONFIG.appearance.defaultAccent,
          ) && <CardOutline />}
        </div>
        <LayerLabel
          title={title}
          count={childCount}
          accent={accent}
          description={summary}
          intro={intro}
          width={size.width * zoom}
          height={size.height * zoom}
          zoom={zoom}
          fontSize={screenTitleFont(zoom)}
        />
      </div>
    </ViewportPortal>
  );
});
