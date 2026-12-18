// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useStore } from '@xyflow/react';

import { FRAME_DESIGN_CONFIG } from './frameDesign';
import { getFrameAccentMarkerColor } from './frameHeaderMetrics';
import { useFrameRegionVisible } from './FrameZoomContext';
import { InstructionFrameBadge } from './InstructionFrameBadge';
import { FAR_TITLE_TYPOGRAPHY } from '../design/farZoomDesign';

import type { FrameHeaderMetrics } from './frameHeaderMetrics';
import type { SpaceInstructionFrameKind } from '@huabu/shared';
import type { ReactNode } from 'react';

interface FrameHeaderProps {
  metrics: FrameHeaderMetrics;
  accent: string | null;
  instructionKind?: SpaceInstructionFrameKind | null;
  directAgentCount?: number;
  children: ReactNode;
}

export function FrameHeader({
  metrics,
  titleMetrics = metrics,
  accent,
  instructionKind,
  directAgentCount = 0,
  children,
}: FrameHeaderProps & { titleMetrics?: FrameHeaderMetrics }) {
  const { minGap, gapRatio, markerSizeRatio } = FRAME_DESIGN_CONFIG.header;
  return (
    <div
      className="pointer-events-none absolute z-10 flex min-w-0 items-center overflow-hidden"
      style={{
        left: titleMetrics.left,
        top: titleMetrics.top,
        height: titleMetrics.height,
        maxWidth: titleMetrics.maxWidth,
        gap: Math.max(minGap, metrics.height * gapRatio),
        fontSize: titleMetrics.fontSize,
        lineHeight: `${titleMetrics.height}px`,
      }}
    >
      <span
        aria-hidden="true"
        className="shrink-0 rounded-full"
        style={{
          width: metrics.height * markerSizeRatio,
          height: metrics.height * markerSizeRatio,
          backgroundColor: getFrameAccentMarkerColor(accent),
        }}
      />
      <div className="relative inline-grid min-w-0 shrink items-center">
        {children}
      </div>
      {instructionKind ? (
        <InstructionFrameBadge
          kind={instructionKind}
          directAgentCount={directAgentCount}
          titleFontSize={metrics.fontSize}
        />
      ) : null}
    </div>
  );
}

/** Keep the editor mounted while the region label takes over its Frame. */
export function FrameZoomHeader({
  id,
  frameWidth,
  headerInset,
  maxTitleScale = Number.POSITIVE_INFINITY,
  ...props
}: FrameHeaderProps & {
  id: string;
  frameWidth: number;
  headerInset: number;
  maxTitleScale?: number;
}) {
  const { metrics } = props;
  const visible = useFrameRegionVisible(id);
  const titleScale = useStore((state) =>
    visible
      ? 1
      : Math.max(
          1,
          Math.min(
            maxTitleScale,
            FAR_TITLE_TYPOGRAPHY.labelFont /
              (metrics.fontSize * state.transform[2]),
          ),
        ),
  );

  let titleMetrics = metrics;
  if (titleScale > 1) {
    const { edgeInset, minWidth } = FRAME_DESIGN_CONFIG.header;
    const fontSize = metrics.fontSize * titleScale;
    const height = metrics.height * titleScale;
    const extraTitleWidth = 3 * (fontSize - metrics.fontSize);
    const left = Math.min(
      metrics.left,
      Math.max(edgeInset, frameWidth - minWidth - extraTitleWidth),
    );
    titleMetrics = {
      left,
      top: Math.min(metrics.top, headerInset - height),
      height,
      fontSize,
      maxWidth: Math.max(0, frameWidth - left - edgeInset),
    };
  }

  return (
    <div
      data-frame-header=""
      className="pointer-events-none absolute inset-0"
      inert={visible || undefined}
      aria-hidden={visible || undefined}
      style={{ visibility: visible ? 'hidden' : undefined }}
    >
      <FrameHeader {...props} titleMetrics={titleMetrics} />
    </div>
  );
}
