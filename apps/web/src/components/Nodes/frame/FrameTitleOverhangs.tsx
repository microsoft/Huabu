// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useInternalNode, useStore, ViewportPortal } from '@xyflow/react';
import { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';

import { frameVisualMetricsForSize } from './frameDesign';
import { FrameHeader } from './FrameHeader';
import {
  getFrameHeaderMetrics,
  getFrameTitleMetrics,
  getFrameTitleScale,
} from './frameHeaderMetrics';
import { useFrameRegionVisible } from './FrameZoomContext';
import { useFrameTitleInfo } from './useFrameTitleInfo';
import { FAR_TITLE_TYPOGRAPHY } from '../design/farZoomDesign';
import { NODE_TYPOGRAPHY } from '../design/nodeTypography';

import type { FrameNodeType } from './FrameNode';

function FrameTitleOverhang({ id }: { id: string }) {
  const node = useInternalNode<FrameNodeType>(id);
  const regionVisible = useFrameRegionVisible(id);
  const { label, ...titleInfo } = useFrameTitleInfo(id, node?.data);
  const [panY, zoom, viewportHeight] = useStore(
    useShallow(({ transform, height }) => [transform[1], transform[2], height]),
  );
  const { childInsetX, childTop } = useStore(
    useShallow((state) => {
      let childInsetX = Number.POSITIVE_INFINITY;
      let childTop = Number.POSITIVE_INFINITY;
      for (const child of state.parentLookup.get(id)?.values() ?? []) {
        childInsetX = Math.min(childInsetX, child.position.x);
        if (!child.hidden && Number.isFinite(child.position.y)) {
          childTop = Math.min(childTop, child.position.y);
        }
      }
      return {
        childInsetX: Number.isFinite(childInsetX) ? childInsetX : null,
        childTop,
      };
    }),
  );

  if (!node || regionVisible) return null;
  const { width, height } = node.measured;
  if (!width || !height) return null;
  const { x, y } = node.internals.positionAbsolute;
  const visual = frameVisualMetricsForSize(width, height);
  const metrics = getFrameHeaderMetrics(
    node.data.layoutMode && node.data.layoutMode !== 'free'
      ? visual.contentSpacing
      : childInsetX,
    width,
    visual.titleFontSize,
    visual.headerInset,
  );
  const headerInset = Math.min(visual.headerInset, height, childTop);
  const titleMetrics = getFrameTitleMetrics(
    metrics,
    width,
    headerInset,
    getFrameTitleScale(metrics, headerInset, zoom),
  );
  if (panY + (y + titleMetrics.top) * zoom >= viewportHeight) return null;

  return (
    <ViewportPortal>
      <div
        data-frame-title-overhang=""
        className="pointer-events-none absolute [&_*]:pointer-events-none!"
        style={{ left: x, top: y, width, height, zIndex: node.internals.z }}
      >
        <FrameHeader
          {...titleInfo}
          metrics={metrics}
          titleMetrics={titleMetrics}
        >
          <span className="text-fg-default min-w-0 truncate font-semibold whitespace-pre">
            {label}
          </span>
        </FrameHeader>
      </div>
    </ViewportPortal>
  );
}

/** Retain the visible strip above a culled Frame without extending its body. */
export function FrameTitleOverhangs() {
  const nodes = useStore((state) => state.nodes);
  const frameIds = useMemo(
    () =>
      nodes
        .filter(
          (node) =>
            node.type === 'frame' &&
            !node.parentId &&
            !node.hidden &&
            !node.data.contentMissing,
        )
        .map((node) => node.id),
    [nodes],
  );
  const overhangIds = useStore(
    useShallow((state) => {
      const [panX, panY, zoom] = state.transform;
      if (
        NODE_TYPOGRAPHY.cardTitle.size * zoom >=
        FAR_TITLE_TYPOGRAPHY.labelFont
      )
        return [];

      return frameIds.filter((id) => {
        const node = state.nodeLookup.get(id);
        // React Flow keeps unmeasured and dragging nodes mounted.
        if (!node?.internals.handleBounds || node.dragging) return false;
        const { width, height } = node.measured;
        if (!width || !height) return false;
        const { x, y } = node.internals.positionAbsolute;
        const screenTop = panY + y * zoom;
        const screenLeft = panX + x * zoom;
        return (
          screenTop >= state.height &&
          screenTop < state.height + FAR_TITLE_TYPOGRAPHY.labelLine &&
          screenLeft < state.width &&
          screenLeft + width * zoom > 0
        );
      });
    }),
  );

  return overhangIds.map((id) => <FrameTitleOverhang key={id} id={id} />);
}
