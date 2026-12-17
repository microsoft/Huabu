// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useEffect, useMemo, useRef, useState } from 'react';

import { getRecentCanvasConversation } from '@/api/canvas';
import { querySpaceCards } from '@/api/spaceCard';
import useCanvasStore from '@/store/canvasStore';
import {
  commentDestinationKey,
  commentedNodeKey,
  isCommentScopeCurrent,
  rememberCommentDestination,
  useCommentDestinationMemory,
} from '@/store/commentDestinationMemory';
import { conversationViewForNode } from '@/store/conversationOwner';
import { useHiddenSpacesStore } from '@/store/hiddenSpacesStore';
import { usePanelStore } from '@/store/panelStore';
import {
  getSpaceSnapshot,
  useSpaceDocumentStore,
} from '@/store/spaceDocumentStore';
import { useWorkspaceStore } from '@/store/workspaceStore';
import { producerConversation } from '@/utils/agentSources';

import type { CommentDestination } from '@/store/commentDestinationMemory';
import type {
  AgentBinding,
  AgentConversationView,
  AgentIcon,
  AgentMode,
  SpaceCardQueryResponse,
} from '@huabu/shared';
import type { Node } from '@xyflow/react';

type Candidate = CommentDestination & { title: string; available: boolean };

export type OtherSpaceCommentCandidate = {
  canvasId: string;
  spaceTitle: string | null;
  nodeId: string;
  threadId: string;
  title: string;
  available: boolean;
  agentBinding?: AgentBinding;
  agentMode?: AgentMode;
  agentIcon?: AgentIcon;
  lastActivityAt?: number;
};

export function commentDestinationTitle(
  item: Candidate,
  candidates: readonly Candidate[],
  untitled: string,
) {
  const title = item.title || untitled;
  return candidates.some(
    (other) => other.nodeId !== item.nodeId && other.title === item.title,
  )
    ? `${title} · ${item.nodeId}`
    : title;
}

export function resolveCommentDestination(
  canvasId: string,
  destination: CommentDestination | null,
  otherSpaceCandidates: readonly OtherSpaceCommentCandidate[] = [],
): AgentConversationView | null {
  if (!destination) return null;
  const targetCanvasId = destination.canvasId || canvasId;
  if (!targetCanvasId) return null;
  const canvas = useCanvasStore.getState();

  if (targetCanvasId !== canvasId) {
    if (canvas.pendingForkThreadIds[destination.threadId]) return null;
    const inOtherCandidates = otherSpaceCandidates.some(
      (item) =>
        item.canvasId === targetCanvasId &&
        item.nodeId === destination.nodeId &&
        item.threadId === destination.threadId &&
        item.available,
    );
    const targetNodes =
      canvas.canvasId === targetCanvasId
        ? canvas.isLoading
          ? []
          : canvas.nodes
        : getSpaceSnapshot(targetCanvasId).nodes;
    const node = targetNodes.find((item) => item.id === destination.nodeId);
    const localView = node
      ? conversationViewForNode(node, targetCanvasId)
      : null;
    if (
      inOtherCandidates ||
      (localView &&
        localView.conversationOwner.threadId === destination.threadId)
    ) {
      return {
        presentationAnchor: {
          canvasId: targetCanvasId,
          nodeId: destination.nodeId,
        },
        conversationOwner: {
          canvasId: targetCanvasId,
          nodeId: destination.nodeId,
          threadId: destination.threadId,
        },
      };
    }
    return null;
  }

  const pooledDoc = useSpaceDocumentStore.getState().documents[canvasId];
  const spaceReady =
    (canvas.canvasId === canvasId && !canvas.isLoading) ||
    Boolean(pooledDoc && !pooledDoc.isLoading && !pooledDoc.notFound);
  const nodes =
    canvas.canvasId === canvasId ? canvas.nodes : (pooledDoc?.nodes ?? []);
  const node = nodes.find((item) => item.id === destination.nodeId);
  const view = node ? conversationViewForNode(node, canvasId) : null;
  return spaceReady &&
    view &&
    view.conversationOwner.threadId === destination.threadId &&
    !canvas.pendingForkThreadIds[view.conversationOwner.threadId]
    ? view
    : null;
}

function normalizeRememberedForCanvas(
  canvasId: string,
  remembered: CommentDestination | null,
): CommentDestination | null {
  if (!remembered) return null;
  if (remembered.canvasId && remembered.canvasId === canvasId) {
    return { nodeId: remembered.nodeId, threadId: remembered.threadId };
  }
  return remembered;
}

/**
 * Whether a conversation in another Space may still be there: it is, or the
 * Space is not loaded here and so cannot say it is not. A loaded Space that
 * has no node for it, or whose node now holds another thread, or that is
 * forking it, says it is gone.
 */
function otherSpaceMayHold(
  destination: CommentDestination,
  spaceId: string,
): boolean {
  const canvas = useCanvasStore.getState();
  const doc = useSpaceDocumentStore.getState().documents[spaceId];
  const nodes =
    canvas.canvasId === spaceId
      ? canvas.isLoading
        ? null
        : canvas.nodes
      : doc && !doc.isLoading && !doc.notFound
        ? doc.nodes
        : null;
  if (!nodes) return true;
  const node = nodes.find((item) => item.id === destination.nodeId);
  const view = node ? conversationViewForNode(node, spaceId) : null;
  return (
    view?.conversationOwner.threadId === destination.threadId &&
    !canvas.pendingForkThreadIds[destination.threadId]
  );
}

/**
 * The conversation a comment on `commentedNodeId` goes to before anything
 * about the Space as a whole is consulted: the one that node was last sent
 * to, else the one that last made or changed it. Either must have a node here
 * and not be still being forked, or the next rule is tried.
 */
function destinationForNode(
  canvasId: string,
  nodes: readonly Node[],
  memory: ReturnType<typeof useCommentDestinationMemory.getState>,
  commentedNodeId: string,
): CommentDestination | null {
  const pendingForks = useCanvasStore.getState().pendingForkThreadIds;
  const conversations = nodes.flatMap((node) => {
    const view = conversationViewForNode(node, canvasId);
    const threadId = view?.conversationOwner.threadId;
    return threadId && !pendingForks[threadId]
      ? [{ nodeId: node.id, threadId }]
      : [];
  });
  const sent = memory.byNode.get(commentedNodeKey(canvasId, commentedNodeId));
  // One that is gone or still being forked is passed over to the next rule.
  if (
    sent &&
    (sent.canvasId && sent.canvasId !== canvasId
      ? otherSpaceMayHold(sent, sent.canvasId)
      : conversations.some(
          (item) =>
            item.nodeId === sent.nodeId && item.threadId === sent.threadId,
        ))
  )
    return sent;
  const node = nodes.find((item) => item.id === commentedNodeId);
  return node ? (producerConversation(node.data, conversations) ?? null) : null;
}

function createSession(canvasId: string, commentedNodeId?: string) {
  const memory = useCommentDestinationMemory.getState();
  const canvas = useCanvasStore.getState();
  const pooledDoc = canvasId
    ? useSpaceDocumentStore.getState().documents[canvasId]
    : undefined;
  const nodes =
    canvas.canvasId === canvasId ? canvas.nodes : (pooledDoc?.nodes ?? []);
  const own =
    canvasId && commentedNodeId
      ? destinationForNode(canvasId, nodes, memory, commentedNodeId)
      : null;
  const remembered = own ? null : memory.lastComment;
  const rawDestination =
    own ??
    (remembered?.kind === 'agent'
      ? remembered.destination
      : remembered
        ? null
        : memory.lastPreview);
  const destination = normalizeRememberedForCanvas(canvasId, rawDestination);
  return {
    canvasId,
    commentedNodeId,
    scope: memory.scope,
    destination,
    temporary: remembered?.kind === 'temporary',
    resolved: !canvasId || !!remembered || !!destination,
    previewOrder: memory.previewOrder,
    activity: new Map(
      nodes.map((node) => [
        commentDestinationKey({
          nodeId: node.id,
          threadId: String(node.data.threadId ?? ''),
        }),
        typeof node.data.lastActivityAt === 'number'
          ? node.data.lastActivityAt
          : 0,
      ]),
    ),
    recent: null as CommentDestination | null,
    error: null as Error | null,
  };
}

/** Existing owners only; staging never creates, realizes or starts an Agent. */
export function useCommentDestination(
  canvasId: string,
  /** The node the comment is about; its own conversation is the default. */
  commentedNodeId?: string,
) {
  const nodes = useCanvasStore((state) => state.nodes);
  const pendingForks = useCanvasStore((state) => state.pendingForkThreadIds);
  const activeCanvasId = useCanvasStore((state) => state.canvasId);
  const isLoading = useCanvasStore((state) => state.isLoading);
  const isStudio = usePanelStore((state) => state.isStudio);
  const pooledDoc = useSpaceDocumentStore((state) =>
    canvasId ? state.documents[canvasId] : undefined,
  );
  const pooledDocuments = useSpaceDocumentStore((state) => state.documents);
  const spaceTitles = useWorkspaceStore((state) => state.spaceTitles);
  const spaceSummaries = useWorkspaceStore((state) => state.spaceSummaries);
  const hiddenCanvasIds = useHiddenSpacesStore(
    (state) => state.hiddenCanvasIds,
  );
  const scope = useCommentDestinationMemory((state) => state.scope);
  const [session, setSession] = useState(() =>
    createSession(canvasId, commentedNodeId),
  );
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const [retry, setRetry] = useState(0);
  const [otherSpacesExpanded, setOtherSpacesExpanded] = useState(
    () => !canvasId && isStudio,
  );
  const [otherSpacesLoading, setOtherSpacesLoading] = useState(false);
  const [queriedSpaces, setQueriedSpaces] = useState<
    SpaceCardQueryResponse['spaces']
  >({});

  if (
    session.canvasId !== canvasId ||
    session.commentedNodeId !== commentedNodeId
  ) {
    setSession(createSession(canvasId, commentedNodeId));
  }
  const spaceReady = canvasId
    ? (activeCanvasId === canvasId && !isLoading) ||
      Boolean(pooledDoc && !pooledDoc.isLoading && !pooledDoc.notFound)
    : isStudio;
  const current =
    session.canvasId === canvasId &&
    session.scope === scope &&
    spaceReady &&
    isCommentScopeCurrent(canvasId, session.scope);

  const localNodes =
    activeCanvasId === canvasId
      ? nodes
      : pooledDoc && !pooledDoc.isLoading && !pooledDoc.notFound
        ? pooledDoc.nodes
        : [];
  const candidates: Candidate[] = localNodes.flatMap((node) => {
    const view = conversationViewForNode(node, canvasId);
    if (!view?.conversationOwner.threadId) return [];
    return [
      {
        nodeId: node.id,
        threadId: view.conversationOwner.threadId,
        title: typeof node.data.label === 'string' ? node.data.label : '',
        available: current && !pendingForks[view.conversationOwner.threadId],
      },
    ];
  });
  const pinned =
    session.destination && !session.destination.canvasId
      ? commentDestinationKey(session.destination)
      : null;
  const recent = session.recent && commentDestinationKey(session.recent);
  const previewOrderOf = (candidate: CommentDestination) =>
    (canvasId
      ? session.previewOrder.get(
          commentDestinationKey({
            canvasId: candidate.canvasId || canvasId,
            nodeId: candidate.nodeId,
            threadId: candidate.threadId,
          }),
        )
      : undefined) ??
    session.previewOrder.get(commentDestinationKey(candidate)) ??
    0;
  candidates.sort((a, b) => {
    const left = commentDestinationKey(a);
    const right = commentDestinationKey(b);
    return (
      Number(right === pinned) - Number(left === pinned) ||
      previewOrderOf(b) - previewOrderOf(a) ||
      Number(right === recent) - Number(left === recent) ||
      (session.activity.get(right) ?? 0) - (session.activity.get(left) ?? 0) ||
      (left < right ? -1 : left > right ? 1 : 0)
    );
  });
  const candidatesRef = useRef(candidates);
  candidatesRef.current = candidates;

  const otherSpaceIds = useMemo(() => {
    const hiddenSet = new Set(hiddenCanvasIds);
    const ids = new Set<string>();
    if (
      activeCanvasId &&
      activeCanvasId !== canvasId &&
      !hiddenSet.has(activeCanvasId)
    ) {
      ids.add(activeCanvasId);
    }
    for (const id of Object.keys(pooledDocuments)) {
      if (id && id !== canvasId && !hiddenSet.has(id)) ids.add(id);
    }
    for (const id of Object.keys(spaceTitles)) {
      if (id && id !== canvasId && !hiddenSet.has(id)) ids.add(id);
    }
    if (
      session.destination?.canvasId &&
      session.destination.canvasId !== canvasId
    ) {
      ids.add(session.destination.canvasId);
    }
    return [...ids].sort((a, b) => {
      const aUpdated = spaceSummaries[a]?.updatedAt ?? 0;
      const bUpdated = spaceSummaries[b]?.updatedAt ?? 0;
      return bUpdated - aUpdated;
    });
  }, [
    activeCanvasId,
    canvasId,
    hiddenCanvasIds,
    pooledDocuments,
    session.destination?.canvasId,
    spaceSummaries,
    spaceTitles,
  ]);

  const otherQueryIdsKey = useMemo(() => {
    if (otherSpacesExpanded) {
      return otherSpaceIds.slice(0, 50).join('\0');
    }
    if (
      session.destination?.canvasId &&
      session.destination.canvasId !== canvasId
    ) {
      return session.destination.canvasId;
    }
    return '';
  }, [
    canvasId,
    otherSpaceIds,
    otherSpacesExpanded,
    session.destination?.canvasId,
  ]);

  useEffect(() => {
    if (!otherSpacesExpanded) return;
    if (Object.keys(useWorkspaceStore.getState().spaceTitles).length === 0) {
      void useWorkspaceStore.getState().refreshSpaceTitles();
    }
  }, [otherSpacesExpanded]);

  useEffect(() => {
    if (!otherQueryIdsKey) return;
    const ids = otherQueryIdsKey.split('\0').filter(Boolean);
    if (ids.length === 0) return;
    const controller = new AbortController();
    setOtherSpacesLoading(true);
    void querySpaceCards(ids, controller.signal)
      .then((response) => {
        if (controller.signal.aborted) return;
        setQueriedSpaces((prev) => ({ ...prev, ...response.spaces }));
      })
      .catch(() => {
        // Best-effort cross-Space discovery; local destinations remain usable.
      })
      .finally(() => {
        if (!controller.signal.aborted) setOtherSpacesLoading(false);
      });
    return () => controller.abort();
  }, [otherQueryIdsKey, retry]);

  const otherSpaceCandidates = useMemo<OtherSpaceCommentCandidate[]>(() => {
    const items: OtherSpaceCommentCandidate[] = [];
    for (const otherId of otherSpaceIds) {
      const doc = pooledDocuments[otherId];
      const card = queriedSpaces[otherId];
      const spaceTitle =
        spaceTitles[otherId]?.trim() ||
        doc?.title?.trim() ||
        (card?.status === 'ready' ? card.title?.trim() : null) ||
        null;

      if (otherId === activeCanvasId && !isLoading) {
        for (const node of nodes) {
          const view = conversationViewForNode(node, otherId);
          if (!view?.conversationOwner.threadId) continue;
          items.push({
            canvasId: otherId,
            spaceTitle,
            nodeId: node.id,
            threadId: view.conversationOwner.threadId,
            title: typeof node.data.label === 'string' ? node.data.label : '',
            available:
              current && !pendingForks[view.conversationOwner.threadId],
            agentBinding: node.data.agentBinding as AgentBinding | undefined,
            agentMode: node.data.agentMode as AgentMode | undefined,
            agentIcon: node.data.agentIcon as AgentIcon | undefined,
            lastActivityAt:
              typeof node.data.lastActivityAt === 'number'
                ? node.data.lastActivityAt
                : undefined,
          });
        }
        continue;
      }

      if (doc && !doc.isLoading && !doc.notFound) {
        for (const node of doc.nodes) {
          const view = conversationViewForNode(node, otherId);
          if (!view?.conversationOwner.threadId) continue;
          items.push({
            canvasId: otherId,
            spaceTitle,
            nodeId: node.id,
            threadId: view.conversationOwner.threadId,
            title: typeof node.data.label === 'string' ? node.data.label : '',
            available:
              current && !pendingForks[view.conversationOwner.threadId],
            agentBinding: node.data.agentBinding as AgentBinding | undefined,
            agentMode: node.data.agentMode as AgentMode | undefined,
            agentIcon: node.data.agentIcon as AgentIcon | undefined,
            lastActivityAt:
              typeof node.data.lastActivityAt === 'number'
                ? node.data.lastActivityAt
                : undefined,
          });
        }
        continue;
      }

      if (card?.status === 'ready') {
        for (const agent of card.activity) {
          items.push({
            canvasId: otherId,
            spaceTitle,
            nodeId: agent.nodeId,
            threadId: agent.threadId,
            title: agent.title ?? '',
            available: current && !pendingForks[agent.threadId],
            agentBinding: agent.agentBinding,
            agentMode: agent.agentMode,
            agentIcon: agent.agentIcon,
            lastActivityAt: agent.lastActivityAt,
          });
        }
      }
    }

    const pinnedOther =
      session.destination?.canvasId && session.destination.canvasId !== canvasId
        ? commentDestinationKey(session.destination)
        : null;
    items.sort((a, b) => {
      const left = commentDestinationKey(a);
      const right = commentDestinationKey(b);
      return (
        Number(right === pinnedOther) - Number(left === pinnedOther) ||
        (session.previewOrder.get(right) ?? 0) -
          (session.previewOrder.get(left) ?? 0) ||
        (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0) ||
        (left < right ? -1 : left > right ? 1 : 0)
      );
    });
    return items;
  }, [
    activeCanvasId,
    canvasId,
    current,
    isLoading,
    nodes,
    otherSpaceIds,
    pendingForks,
    pooledDocuments,
    queriedSpaces,
    session.destination,
    session.previewOrder,
    spaceTitles,
  ]);

  useEffect(() => {
    const initial = sessionRef.current;
    if (
      !canvasId ||
      initial.canvasId !== canvasId ||
      initial.resolved ||
      initial.error ||
      !isCommentScopeCurrent(canvasId, initial.scope)
    )
      return;
    const controller = new AbortController();
    void getRecentCanvasConversation(canvasId, controller.signal).then(
      ({ conversation }) => {
        if (
          controller.signal.aborted ||
          sessionRef.current !== initial ||
          !isCommentScopeCurrent(canvasId, initial.scope)
        )
          return;
        const available = candidatesRef.current.filter(
          (item) => item.available,
        );
        const single = available.length === 1 ? available[0] : null;
        const next = {
          ...initial,
          destination:
            conversation ??
            (single
              ? {
                  nodeId: single.nodeId,
                  threadId: single.threadId,
                }
              : null),
          recent: conversation,
          resolved: true,
          error: null,
        };
        sessionRef.current = next;
        setSession(next);
      },
      (reason: unknown) => {
        if (
          controller.signal.aborted ||
          sessionRef.current !== initial ||
          !isCommentScopeCurrent(canvasId, initial.scope)
        )
          return;
        const next = {
          ...initial,
          error: reason instanceof Error ? reason : new Error(String(reason)),
        };
        sessionRef.current = next;
        setSession(next);
      },
    );
    return () => controller.abort();
  }, [canvasId, commentedNodeId, retry, scope, current]);

  const isCrossSpaceSelected = Boolean(
    session.destination?.canvasId && session.destination.canvasId !== canvasId,
  );
  const selected = !isCrossSpaceSelected
    ? candidates.find(
        (item) =>
          item.nodeId === session.destination?.nodeId &&
          item.threadId === session.destination.threadId,
      )
    : undefined;
  const selectedOther = isCrossSpaceSelected
    ? otherSpaceCandidates.find(
        (item) =>
          item.canvasId === session.destination?.canvasId &&
          item.nodeId === session.destination.nodeId &&
          item.threadId === session.destination.threadId,
      )
    : undefined;
  const hasOtherSpaces =
    isStudio || otherSpaceIds.length > 0 || otherSpaceCandidates.length > 0;

  return {
    candidates,
    otherSpaceCandidates,
    hasOtherSpaces,
    otherSpacesExpanded,
    otherSpacesLoading,
    toggleOtherSpaces: () => setOtherSpacesExpanded((prev) => !prev),
    destination: session.destination,
    available:
      current &&
      (isCrossSpaceSelected
        ? selectedOther?.available === true
        : selected?.available === true),
    scopeValid: current,
    temporary: session.temporary,
    loading:
      current &&
      ((!session.resolved && !session.error) ||
        (isCrossSpaceSelected && otherSpacesLoading && !selectedOther)),
    error: session.error,
    isCurrent: () => isCommentScopeCurrent(canvasId, session.scope),
    resolve: () =>
      isCommentScopeCurrent(canvasId, session.scope)
        ? resolveCommentDestination(
            canvasId,
            session.destination,
            otherSpaceCandidates,
          )
        : null,
    rememberStaged: (
      threadId: string,
      overrideDestination?: CommentDestination | null,
    ) =>
      rememberCommentDestination(
        canvasId,
        session.scope,
        overrideDestination !== undefined
          ? overrideDestination
          : session.destination,
        threadId,
        commentedNodeId,
      ),
    choose: (choice: CommentDestination | null) => {
      if (!isCommentScopeCurrent(canvasId, session.scope)) return;
      const normalized =
        choice && choice.canvasId === canvasId
          ? { nodeId: choice.nodeId, threadId: choice.threadId }
          : choice;
      const next = {
        ...session,
        destination: normalized,
        resolved: true,
        temporary: false,
        error: null,
      };
      sessionRef.current = next;
      setSession(next);
    },
    retry: () => {
      if (session.resolved || !isCommentScopeCurrent(canvasId, session.scope))
        return;
      const next = { ...session, error: null };
      sessionRef.current = next;
      setSession(next);
      setRetry((value) => value + 1);
    },
  };
}
