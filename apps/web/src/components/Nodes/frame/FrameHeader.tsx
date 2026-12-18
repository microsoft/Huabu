// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useStore } from '@xyflow/react';
import { useTranslation } from 'react-i18next';

import {
  classifySpaceInstructionFrame,
  directAgentNodeIdsForFrame,
} from '@huabu/shared';
import { frameAccentToken } from '@huabu/shared/canvas-engine';

import useCanvasStore from '@/store/canvasStore';

import { FRAME_DESIGN_CONFIG } from './frameDesign';
import {
  getFrameAccentMarkerColor,
  getFrameTitleMetrics,
  getFrameTitleScale,
} from './frameHeaderMetrics';
import { useFrameRegionVisible } from './FrameZoomContext';
import { InstructionFrameBadge } from './InstructionFrameBadge';

import type { FrameHeaderMetrics } from './frameHeaderMetrics';
import type { CanvasFrameNodeData } from '@/components/Nodes/types';
import type { SpaceInstructionFrameKind } from '@huabu/shared';
import type { ReactNode } from 'react';

interface FrameHeaderProps {
  metrics: FrameHeaderMetrics;
  accent: string | null;
  instructionKind?: SpaceInstructionFrameKind | null;
  directAgentCount?: number;
  children: ReactNode;
}

export function useFrameTitleInfo(id: string, data?: CanvasFrameNodeData) {
  const { t } = useTranslation();
  const label =
    (typeof data?.label === 'string' ? data.label.trim() : '') ||
    t('layers.filterLabels.frame');
  const accent = frameAccentToken(data?.style?.accent);
  const instructionKind = classifySpaceInstructionFrame(
    data?.label,
    data?.labelSource,
  );
  const directAgentCount = useCanvasStore((state) =>
    instructionKind === 'prompt'
      ? directAgentNodeIdsForFrame(state.nodes, state.edges, id).size
      : 0,
  );
  return { label, accent, instructionKind, directAgentCount };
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
  nested = false,
  ...props
}: FrameHeaderProps & {
  id: string;
  frameWidth: number;
  headerInset: number;
  nested?: boolean;
}) {
  const { metrics } = props;
  const visible = useFrameRegionVisible(id);
  const titleScale = useStore((state) =>
    visible
      ? 1
      : getFrameTitleScale(metrics, headerInset, state.transform[2], nested),
  );
  const titleMetrics = getFrameTitleMetrics(
    metrics,
    frameWidth,
    headerInset,
    titleScale,
  );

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
