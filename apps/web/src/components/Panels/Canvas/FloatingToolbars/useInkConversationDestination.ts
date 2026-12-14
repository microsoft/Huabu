// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useCallback, useEffect, useRef, useState } from 'react';

import { getRecentCanvasConversation } from '@/api/canvas';

import type { AgentChoice } from '@/components/Panels/ChatPanel/agentMenu';
import type { RecentCanvasConversationResponse } from '@huabu/shared';

export type InkDestination =
  | { kind: 'unresolved' }
  | { kind: 'new'; choice?: AgentChoice }
  /** The Space Assistant: the Server picks or starts the worker. */
  | { kind: 'space' }
  | { kind: 'continue'; nodeId: string; threadId: string };

interface ConversationCandidate {
  nodeId: string;
  threadId?: string;
  available: boolean;
  inkCompatible: boolean;
}

interface DestinationDraft {
  canvasId: string;
  selectionSession: object | null;
  retry: number;
  /** Whether the Space Assistant was on when the destination was chosen. */
  spaceAssistant: boolean;
  destination: InkDestination;
  loading: boolean;
  refreshing: boolean;
  error: Error | null;
}

const UNRESOLVED: InkDestination = { kind: 'unresolved' };

function resolveDefaultDestination(
  conversation: RecentCanvasConversationResponse['conversation'],
  candidates: readonly ConversationCandidate[],
  spaceAssistant: boolean,
): InkDestination {
  if (spaceAssistant) return { kind: 'space' };
  const compatible = candidates.filter((candidate) => candidate.inkCompatible);
  const available = compatible.filter(
    (candidate) => candidate.available && candidate.threadId,
  );
  const single = available.length === 1 ? available[0] : undefined;
  const excluded =
    conversation &&
    candidates.some(
      (candidate) =>
        candidate.nodeId === conversation.nodeId && !candidate.inkCompatible,
    );
  return conversation && !excluded
    ? { kind: 'continue', ...conversation }
    : single?.threadId
      ? {
          kind: 'continue',
          nodeId: single.nodeId,
          threadId: single.threadId,
        }
      : compatible.length === 0
        ? { kind: 'new' }
        : UNRESOLVED;
}

export function useInkConversationDestination({
  canvasId,
  hasSelection,
  selecting,
  selectionSession,
  conversations,
  spaceAssistant,
}: {
  canvasId: string;
  hasSelection: boolean;
  selecting: boolean;
  selectionSession: object | null;
  conversations: readonly ConversationCandidate[];
  /** The Space Assistant is on, so it is the default destination. */
  spaceAssistant: boolean;
}) {
  const [draft, setDraft] = useState<DestinationDraft | null>(null);
  const draftRef = useRef<DestinationDraft | null>(null);
  const [retry, setRetry] = useState(0);
  const generation = useRef(0);
  const prefetchedRecentRef = useRef<{
    canvasId: string;
    conversation: RecentCanvasConversationResponse['conversation'];
  } | null>(null);
  const candidatesRef = useRef(conversations);
  candidatesRef.current = conversations;
  const updateDraft = useCallback((next: DestinationDraft | null) => {
    draftRef.current = next;
    setDraft(next);
  }, []);

  useEffect(() => {
    if (hasSelection || selecting) return;
    if (prefetchedRecentRef.current?.canvasId === canvasId) return;
    const controller = new AbortController();
    void getRecentCanvasConversation(canvasId, controller.signal).then(
      ({ conversation }) => {
        if (controller.signal.aborted) return;
        prefetchedRecentRef.current = { canvasId, conversation };
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        console.warn(
          'Failed to prefetch the recent Canvas conversation',
          error,
        );
      },
    );
    return () => controller.abort();
  }, [canvasId, hasSelection, selecting]);

  useEffect(() => {
    const request = ++generation.current;
    // A preview can be cancelled; only commit or dismissal replaces its draft.
    if (selecting) return;
    if (!hasSelection) {
      updateDraft(null);
      return;
    }
    const previous = draftRef.current;
    if (
      previous?.canvasId === canvasId &&
      previous.selectionSession === selectionSession &&
      previous.retry === retry &&
      previous.spaceAssistant === spaceAssistant &&
      !previous.refreshing
    )
      return;
    const controller = new AbortController();
    const scope = { canvasId, selectionSession, retry, spaceAssistant };
    const prefetched =
      prefetchedRecentRef.current?.canvasId === canvasId
        ? prefetchedRecentRef.current
        : null;
    const localDestination = resolveDefaultDestination(
      null,
      candidatesRef.current,
      spaceAssistant,
    );
    const destination = prefetched
      ? resolveDefaultDestination(
          prefetched.conversation,
          candidatesRef.current,
          spaceAssistant,
        )
      : localDestination;
    if (destination.kind === 'space') {
      // The assistant needs no conversation: a slow or failing lookup of the
      // recent one must not hold the send back or replace this destination.
      updateDraft({
        ...scope,
        destination,
        loading: false,
        refreshing: false,
        error: null,
      });
      return;
    }
    updateDraft({
      ...scope,
      destination,
      loading: !prefetched && destination.kind === 'unresolved',
      refreshing: true,
      error: null,
    });
    void getRecentCanvasConversation(canvasId, controller.signal).then(
      ({ conversation }) => {
        if (request !== generation.current || controller.signal.aborted) return;
        const candidates = candidatesRef.current;
        prefetchedRecentRef.current = { canvasId, conversation };
        const destination = resolveDefaultDestination(
          conversation,
          candidates,
          spaceAssistant,
        );
        updateDraft({
          ...scope,
          destination,
          loading: false,
          refreshing: false,
          error: null,
        });
      },
      (error: unknown) => {
        if (request !== generation.current || controller.signal.aborted) return;
        updateDraft({
          ...scope,
          destination: UNRESOLVED,
          loading: false,
          refreshing: false,
          error: error instanceof Error ? error : new Error(String(error)),
        });
      },
    );
    return () => {
      controller.abort();
    };
  }, [
    hasSelection,
    selecting,
    selectionSession,
    canvasId,
    retry,
    spaceAssistant,
    updateDraft,
  ]);

  const choose = useCallback(
    (destination: InkDestination) => {
      // A late default response must never replace an explicit choice.
      generation.current++;
      updateDraft({
        canvasId,
        selectionSession,
        retry,
        spaceAssistant,
        destination,
        loading: false,
        refreshing: false,
        error: null,
      });
    },
    [canvasId, selectionSession, retry, spaceAssistant, updateDraft],
  );
  const retryDefault = useCallback(() => setRetry((value) => value + 1), []);
  const active = hasSelection && !selecting;
  const current =
    active &&
    draft?.canvasId === canvasId &&
    draft.selectionSession === selectionSession &&
    draft.retry === retry
      ? draft
      : null;
  return {
    destination: current?.destination ?? UNRESOLVED,
    loading: active && (current?.loading ?? true),
    confirming: active && (current?.refreshing ?? true),
    error: current?.error ?? null,
    choose,
    retryDefault,
  };
}
