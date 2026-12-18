// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useTranslation } from 'react-i18next';

import {
  classifySpaceInstructionFrame,
  directAgentNodeIdsForFrame,
} from '@huabu/shared';
import { frameAccentToken } from '@huabu/shared/canvas-engine';

import useCanvasStore from '@/store/canvasStore';

import type { CanvasFrameNodeData } from '@/components/Nodes/types';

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
