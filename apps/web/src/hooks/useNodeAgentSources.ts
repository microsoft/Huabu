// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useEffect, useMemo } from 'react';

import { readAgentSources } from '@huabu/shared/canvas-engine';

import { useAcpThreadChangesStore } from '@/store/acpThreadChangesStore';
import useCanvasStore from '@/store/canvasStore';
import {
  getConversationTitle,
  refreshConversationTitles,
  useConversationTitleStore,
} from '@/store/conversationTitleStore';
import { openableSources, type OpenableSource } from '@/utils/agentSources';
import { recordedSources } from '@/utils/unseenChanges';

import type { NodeAgentSource, QuestionNodeData } from '@huabu/shared';

/** The Agent Node of a source's conversation, as much as an avatar needs. */
export interface SourceAgentNode {
  nodeId: string;
  label?: string;
  agentBinding?: QuestionNodeData['agentBinding'];
  agentIcon?: QuestionNodeData['agentIcon'];
  agentMode?: QuestionNodeData['agentMode'];
}

/** A source that can be opened, with the Agent Node that owns it if any. */
export interface NodeAgentSourceView extends OpenableSource {
  agentNode?: SourceAgentNode;
}

/** An Agent Node found on the canvas, with the conversation it owns. */
interface OwnedConversation extends SourceAgentNode {
  threadId: string;
}

/** Separates the fields of the selector's one string; no title holds it. */
const SEPARATOR = '\u0000';

/**
 * The conversations whose Agents made or changed a node and that can still
 * be opened: the ones the node names (`data.agentSources`), the latest
 * first, then the ones only its pending review records name.
 *
 * A conversation counts as being here when its Agent Node is on the canvas,
 * or when it has a title: a standalone chat has no node, and its title is
 * the one thing the page can ask the server about it.
 */
export function useNodeAgentSources(
  nodeId: string,
  stored: unknown,
): NodeAgentSourceView[] {
  const canvasId = useCanvasStore((state) => state.canvasId);
  // A node written before sources were kept on nodes names none, but a
  // change of it that is still under review does: the conversations of its
  // pending review records follow the ones the node names. They carry no
  // time and no turn. One string, so the selector's result is stable.
  const recorded = useAcpThreadChangesStore((state) =>
    recordedSources(state.byThread, nodeId)
      .map(({ threadId, kind }) => `${kind}${SEPARATOR}${threadId}`)
      .join('\n'),
  );
  const sources = useMemo(() => {
    const named = readAgentSources({ agentSources: stored });
    const known = new Set(named.map((source) => source.threadId));
    const reviewed = recorded
      .split('\n')
      .filter(Boolean)
      .map((entry) => {
        const [kind, threadId] = entry.split(SEPARATOR);
        return { threadId, kind, at: 0 } as NodeAgentSource;
      })
      .filter((source) => !known.has(source.threadId));
    return [...named, ...reviewed];
  }, [stored, recorded]);
  const threadIds = useMemo(
    () => sources.map((source) => source.threadId),
    [sources],
  );
  // One string, so the selector's result is stable while nothing the entry
  // shows has changed: the canvas store changes on every tick of a drag.
  const agentNodesKey = useCanvasStore((state) => {
    if (threadIds.length === 0) return '';
    const wanted = new Set(threadIds);
    const found: OwnedConversation[] = [];
    for (const node of state.nodes) {
      if (node.type !== 'question') continue;
      const question = node.data as Partial<QuestionNodeData>;
      if (typeof question.threadId !== 'string') continue;
      if (!wanted.has(question.threadId)) continue;
      found.push({
        nodeId: node.id,
        label: question.label,
        agentBinding: question.agentBinding,
        agentIcon: question.agentIcon,
        agentMode: question.agentMode,
        threadId: question.threadId,
      });
    }
    return JSON.stringify(found);
  });
  const agentNodes = useMemo(() => {
    const byThread = new Map<string, SourceAgentNode>();
    if (!agentNodesKey) return byThread;
    for (const entry of JSON.parse(agentNodesKey) as OwnedConversation[]) {
      const { threadId, ...agentNode } = entry;
      byThread.set(threadId, agentNode);
    }
    return byThread;
  }, [agentNodesKey]);
  const titles = useConversationTitleStore((state) =>
    canvasId
      ? threadIds
          .map(
            (threadId) =>
              getConversationTitle(canvasId, threadId, state).title ?? '',
          )
          .join(SEPARATOR)
      : '',
  );

  // A conversation without a node on the canvas is known only by its title.
  const unowned = useMemo(
    () => threadIds.filter((threadId) => !agentNodes.has(threadId)),
    [threadIds, agentNodes],
  );
  useEffect(() => {
    if (!canvasId || unowned.length === 0) return;
    void refreshConversationTitles(canvasId, unowned);
  }, [canvasId, unowned]);

  return useMemo(() => {
    const titleOf = new Map(
      titles.split(SEPARATOR).map((title, index) => [threadIds[index], title]),
    );
    return openableSources({ agentSources: sources }, (threadId) => {
      const agentNode = agentNodes.get(threadId);
      const title = titleOf.get(threadId) || agentNode?.label || undefined;
      if (!agentNode && !title) return undefined;
      return { ...(agentNode ? { nodeId: agentNode.nodeId } : {}), title };
    }).map((source) => ({
      ...source,
      agentNode: agentNodes.get(source.threadId),
    }));
  }, [sources, threadIds, agentNodes, titles]);
}
