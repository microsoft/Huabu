// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useStore, type ReactFlowState } from '@xyflow/react';
import { useMemo } from 'react';

import { selectSelectedCount } from '@/components/Nodes/shared/selectedCount';
import {
  isLivePageGranted,
  isLocalWebSource,
  nodeBoxSize,
} from '@/components/Nodes/web/livePages';
import {
  LOCAL_PAGE_READING_THRESHOLDS,
  REMOTE_PAGE_READING_THRESHOLDS,
  SEMANTIC_ZOOM_CONFIG,
  resolveNodePresentation,
  type NodePresentationMode,
} from '@/config/semanticZoom';

type ZoomSubscription = 'always' | 'reading' | 'none';

interface NodePresentation {
  mode: NodePresentationMode;
  /**
   * What stands in for the node's content wherever that is not shown: its
   * card, or its far title. Differs from `mode` when the node is reading at a
   * zoom where a card would be too small to read.
   */
  standIn: NodePresentationMode;
  isVisible: boolean;
  isSoleSelected: boolean;
  /** Neutral outside the requested zoom subscription scope. */
  zoom: number;
}

/** Track hysteresis on store updates, without rendering unchanged consumers. */
export function createNodePresentationSelector(
  nodeId: string,
  nodeType: string,
  zoomSubscription: ZoomSubscription = 'always',
) {
  let previous: NodePresentationMode = 'overview';
  // What stands in for a page denied a live place has its own history.
  let previousStandIn: NodePresentationMode = 'overview';
  return (state: ReactFlowState): NodePresentation => {
    const [x, y, zoom] = state.transform;
    const node = state.nodeLookup.get(nodeId);
    const viewportWidth = state.width;
    const viewportHeight = state.height;
    const isSoleSelected =
      node?.selected === true && selectSelectedCount(state.nodes) === 1;
    const { width, height } = nodeBoxSize(node);
    const enabled =
      SEMANTIC_ZOOM_CONFIG.nodeLOD[nodeType]?.minimal === 'minimal';
    const resolved = enabled
      ? resolveNodePresentation(
          zoom,
          width * zoom,
          height * zoom,
          previous,
          nodeType !== 'office' && nodeType !== 'video',
          nodeType,
          nodeType !== 'web'
            ? undefined
            : isLocalWebSource(node?.data?.src)
              ? LOCAL_PAGE_READING_THRESHOLDS
              : REMOTE_PAGE_READING_THRESHOLDS,
          // A page is live whenever it is large enough on screen: a large
          // node far out is still easier to read than a small one up close.
          nodeType === 'web',
        )
      : 'overview';
    // Hysteresis follows the node's own geometry, not the shared page budget.
    previous = resolved;
    const position = node?.internals.positionAbsolute;
    const isVisible =
      !!position &&
      !node?.hidden &&
      viewportWidth > 0 &&
      viewportHeight > 0 &&
      position.x * zoom + x < viewportWidth &&
      position.y * zoom + y < viewportHeight &&
      (position.x + width) * zoom + x > 0 &&
      (position.y + height) * zoom + y > 0;
    // What the node would show were it too small to read, with its own
    // hysteresis: its card, or its far title below the minimal zoom band.
    const standIn = resolveNodePresentation(
      zoom,
      width * zoom,
      height * zoom,
      previousStandIn,
      false,
      nodeType,
    );
    previousStandIn = standIn;
    // A stored page over the live budget shows that stand-in too.
    // Asked on every update, not only while reading: the shared budget keeps
    // its own history of which pages are large enough, and must see them
    // leave reading as well as enter it.
    const granted = nodeType !== 'web' || isLivePageGranted(state, nodeId);
    const denied = resolved === 'reading' && isVisible && !granted;
    const mode = denied ? standIn : resolved;
    return {
      mode,
      standIn,
      isVisible,
      isSoleSelected,
      zoom:
        zoomSubscription === 'always' ||
        (zoomSubscription === 'reading' && mode === 'reading' && isVisible)
          ? zoom
          : 1,
    };
  };
}

function equalPresentation(a: NodePresentation, b: NodePresentation) {
  return (
    a.mode === b.mode &&
    a.standIn === b.standIn &&
    a.isVisible === b.isVisible &&
    a.isSoleSelected === b.isSoleSelected &&
    a.zoom === b.zoom
  );
}

export function useNodePresentation(
  nodeId: string,
  nodeType: string,
  zoomSubscription: ZoomSubscription = 'always',
) {
  const selector = useMemo(
    () => createNodePresentationSelector(nodeId, nodeType, zoomSubscription),
    [nodeId, nodeType, zoomSubscription],
  );
  return useStore(selector, equalPresentation);
}
