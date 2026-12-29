// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  createId,
  isCanvasIntent,
  type AgentChatContext,
  type SelectedStrokeSubset,
} from '@huabu/shared';
import {
  inkResourceAttachments,
  inkSelectionNodeIds,
} from '@huabu/shared/canvas-engine';

import type { ChatMessage } from './chatTypes';
import type { PreparedAgentTurn } from '@/hooks/agentTurnController';

export function sourceMessageMetadata(context: AgentChatContext): {
  selectedNodeIds: string[];
  selectedStrokeIds: SelectedStrokeSubset[];
} {
  const selectedStrokeIds = new Map<string, SelectedStrokeSubset>();
  const visit = (nodes: AgentChatContext['selectedNodes']) => {
    for (const node of nodes) {
      if (node.strokeIds?.length)
        selectedStrokeIds.set(node.id, {
          nodeId: node.id,
          strokeIds: [...node.strokeIds],
        });
      if (node.children) visit(node.children);
    }
  };
  visit(context.selectedNodes);
  return {
    selectedNodeIds: context.selectedNodes.map((node) => node.id),
    selectedStrokeIds: [...selectedStrokeIds.values()],
  };
}

export function createAgentTurnUserMessage(
  prepared: PreparedAgentTurn,
  id: string = createId('message'),
): Extract<ChatMessage, { role: 'user' }> {
  const { selectedNodeIds, selectedStrokeIds } = sourceMessageMetadata(
    prepared.sources.canvasContext,
  );
  return {
    id,
    role: 'user',
    content: prepared.content,
    ...(prepared.quotedComments?.length
      ? { quotedComments: prepared.quotedComments }
      : {}),
    inputKind: prepared.inputKind,
    ...(isCanvasIntent(prepared.inputKind)
      ? { inkInterpretation: { state: 'pending' as const } }
      : {}),
    groundingVisual: prepared.groundingVisual,
    inkResources: prepared.inkResources,
    attachments: prepared.inkResources?.length
      ? [
          ...(prepared.attachments ?? []),
          ...inkResourceAttachments(prepared.inkResources, [
            ...inkSelectionNodeIds(
              prepared.sources.canvasContext.selectedNodes,
            ),
            ...(prepared.attachments ?? []).flatMap((attachment) =>
              attachment.originNodeId ? [attachment.originNodeId] : [],
            ),
          ]),
        ]
      : prepared.attachments,
    ...(selectedNodeIds.length > 0 ? { selectedNodeIds } : {}),
    ...(selectedStrokeIds.length > 0 ? { selectedStrokeIds } : {}),
    ...(prepared.invokedSkills?.length
      ? { invokedSkills: prepared.invokedSkills }
      : {}),
  };
}
