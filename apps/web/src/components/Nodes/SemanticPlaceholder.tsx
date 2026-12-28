// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useStore } from '@xyflow/react';
import { memo } from 'react';

import { NODE_TYPE_LABEL } from '@/config/nodeIcons';
import { resolveFarLabelLayout } from '@/config/semanticZoom';

import {
  FAR_CARD_DESIGN,
  previewDesign,
  screenTitleFont,
} from './design/farZoomDesign';
import { NODE_BORDER_WIDTH } from './design/nodeBoundary';
import { FarZoomLabel } from './semanticZoom/FarZoomLabel';
import { useZoomFade } from './semanticZoom/useZoomFade';

import type { CanvasNodeType, NodeData } from './types';
import type { MarkdownExcerptRow } from '@huabu/shared/canvas-engine';

export interface SemanticLabel {
  title: string;
  description?: string;
  excerpt?: readonly MarkdownExcerptRow[];
}

interface SemanticPlaceholderProps {
  type: CanvasNodeType;
  data: NodeData;
  /** Whether minimal LOD is currently active. */
  active: boolean;
  paintPreview?: boolean;
  /** Canvas-space width of the node. */
  width: number;
  /** Canvas-space height of the node. */
  height: number;
  zoom: number;
  label?: SemanticLabel;
  borderRadius?: number | string;
}

/** Keep continuous zoom updates inside the lightweight visible label layer. */
export const ViewportSemanticPlaceholder = memo(
  function ViewportSemanticPlaceholder(
    props: Omit<SemanticPlaceholderProps, 'zoom'>,
  ) {
    const retained = useZoomFade(
      props.type === 'note' && props.active ? true : null,
    );
    const paintPreview = props.active || retained !== null;
    const zoom = useStore((state) => (paintPreview ? state.transform[2] : 1));
    return (
      <SemanticPlaceholder {...props} paintPreview={paintPreview} zoom={zoom} />
    );
  },
);

/** Text-only minimal layer; the existing node shell owns all surface styling. */
export function SemanticPlaceholder({
  type,
  data,
  active,
  paintPreview = active,
  width,
  height,
  zoom,
  label,
  borderRadius,
}: SemanticPlaceholderProps) {
  const rawLabel =
    label?.title ||
    ('label' in data && typeof data.label === 'string' ? data.label : null) ||
    ('title' in data && typeof data.title === 'string' ? data.title : null) ||
    NODE_TYPE_LABEL[type] ||
    type;

  const screenWidth = Math.max(0, width - NODE_BORDER_WIDTH * 2) * zoom;
  const screenHeight = Math.max(0, height - NODE_BORDER_WIDTH * 2) * zoom;
  const design =
    type === 'note'
      ? previewDesign(screenWidth, screenHeight, screenTitleFont(zoom))
      : type === 'office'
        ? FAR_CARD_DESIGN
        : undefined;
  const layout = resolveFarLabelLayout(screenWidth, screenHeight, design);

  return (
    <div
      className="semantic-lod-placeholder pointer-events-none absolute inset-0 z-10 overflow-hidden"
      style={{ borderRadius }}
      data-lod={active ? 'minimal' : 'full'}
      aria-hidden={!active}
    >
      <FarZoomLabel
        title={rawLabel}
        excerpt={label?.excerpt}
        design={design}
        description={label?.description}
        width={layout.availableWidth}
        height={layout.availableHeight}
        lines={layout.lines}
        verticalInset={layout.verticalInset}
        horizontalInset={layout.horizontalInset}
        zoom={zoom}
        visible={paintPreview && layout.labelRetained}
      />
    </div>
  );
}
