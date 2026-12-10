// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useEffect, useMemo } from 'react';
import { create } from 'zustand';
import { useShallow } from 'zustand/react/shallow';

import { useChatStore } from '@/store/chatStore';
import { usePreviewWorkspaceStore } from '@/store/previewWorkspace/store';

import type { AnnotationCapture } from './annotationCapture';
import type { ImageRegion, QuotedComment } from '@huabu/shared';
import type { Node } from '@xyflow/react';

/** The annotation whose comment form is open; it is not staged yet. */
export const usePendingAnnotation = create<{
  capture: AnnotationCapture | null;
  set: (capture: AnnotationCapture | null) => void;
}>((set) => ({
  capture: null,
  set: (capture) => set({ capture }),
}));

const NO_CONVERSATIONS: ReadonlySet<string> = new Set();

/**
 * The conversations whose composer can still be opened from this Canvas. A
 * draft outlives its conversation in memory, so a mark is drawn only for a
 * draft the person could still send or remove.
 */
const useOpenableConversations = create<{ threadIds: ReadonlySet<string> }>(
  () => ({ threadIds: NO_CONVERSATIONS }),
);

/**
 * Conversations that comments were just staged into but that have no Agent
 * node or Chat tab yet, such as one created from the destination menu's New
 * tab. They stay openable until their draft is gone.
 */
const stagedConversations = new Set<string>();

/** Marks `threadId` openable though nothing on the Canvas shows it yet. */
export function adoptStagedConversation(threadId: string): void {
  const current = useOpenableConversations.getState().threadIds;
  // One that is already openable keeps being decided by its owner or tab.
  if (!current.has(threadId)) {
    stagedConversations.add(threadId);
    useOpenableConversations.setState({
      threadIds: new Set([...current, threadId]),
    });
  }
}

/**
 * Keeps the set of openable conversations current: those owned by an Agent
 * node on the Canvas, those open in a Chat tab, and the Space's own Chat.
 * Called once, by the Canvas.
 */
export function useSyncOpenableConversations(
  canvasId: string | null,
  nodes: readonly Node[],
): void {
  const tabs = usePreviewWorkspaceStore((state) => state.workspace.tabs);
  const spaceThreadId = useChatStore((state) =>
    canvasId ? state.threadMap[canvasId] : undefined,
  );
  useEffect(() => {
    const next = new Set<string>();
    for (const node of nodes) {
      if (node.type === 'question' && typeof node.data.threadId === 'string') {
        next.add(node.data.threadId);
      }
    }
    for (const tab of Object.values(tabs)) {
      if (tab.target.kind === 'chat') next.add(tab.target.threadId);
    }
    if (spaceThreadId) next.add(spaceThreadId);
    const { threadsById } = useChatStore.getState();
    for (const threadId of [...stagedConversations]) {
      if (next.has(threadId)) {
        // It has an owner or a tab now, which decides from here on.
        stagedConversations.delete(threadId);
      } else if (threadsById[threadId]?.pendingQuotedComments.length) {
        next.add(threadId);
      } else {
        stagedConversations.delete(threadId);
      }
    }
    const current = useOpenableConversations.getState().threadIds;
    if (
      next.size !== current.size ||
      [...next].some((threadId) => !current.has(threadId))
    ) {
      useOpenableConversations.setState({ threadIds: next });
    }
  }, [nodes, spaceThreadId, tabs]);
}

/**
 * The staged comment the pointer is over in a composer. Its mark is drawn
 * stronger, which is how a card and the place it points at are told apart
 * from the others.
 */
export const useAnnotationHighlight = create<{
  key: string | null;
  set: (key: string | null) => void;
}>((set) => ({
  key: null,
  set: (key) => set((state) => (state.key === key ? state : { key })),
}));

/** A place on a node that a comment points at, while it is not yet sent. */
export interface AnnotationMark {
  /** The staged comment's draft id, or `pending` while its form is open. */
  key: string;
  quote: string;
  /** Text around the quotation, which tells equal blocks apart. */
  contextBefore: string;
  contextAfter: string;
  /** Present on an Image mark that refers to part of the image. */
  region?: ImageRegion;
  /** The bitmap an Image comment points at; on a Note, a picture in its document. */
  src?: string;
  /** On a Web node: the viewport the region was measured in, in its document. */
  page?: { scrollX: number; scrollY: number; width: number; height: number };
}

type Source = NonNullable<QuotedComment['source']>;

const pointsAt = (
  source: QuotedComment['source'],
  canvasId: string | null,
  nodeId: string,
  /** The Image's displayed source; a comment on another bitmap is not drawn. */
  displayedSrc?: string,
): source is Extract<Source, { kind: 'image' | 'note' }> =>
  (source?.kind === 'image' || source?.kind === 'note') &&
  source.nodeId === nodeId &&
  source.canvasId === canvasId &&
  (source.kind !== 'image' ||
    displayedSrc === undefined ||
    source.src === displayedSrc);

/**
 * The marks to draw on one Image, Note or Web node: every staged comment that points
 * at it, in the draft of any conversation that can still be opened, followed
 * by the annotation whose form is open. A sent or removed comment drops out
 * because it leaves the draft; a deleted or closed conversation's comments
 * drop out with it.
 */
export function useAnnotationMarks(
  canvasId: string | null,
  nodeId: string,
  displayedSrc?: string,
): AnnotationMark[] {
  // A flat list of the stored comment objects keeps the selection
  // shallow-comparable, so unrelated chat updates do not re-render every
  // Image and Note.
  const openable = useOpenableConversations((state) => state.threadIds);
  const staged = useChatStore(
    useShallow((state) => {
      const flat: Array<QuotedComment & { draftId: string }> = [];
      for (const [threadId, thread] of Object.entries(state.threadsById)) {
        if (!openable.has(threadId)) continue;
        for (const comment of thread.pendingQuotedComments) {
          if (pointsAt(comment.source, canvasId, nodeId, displayedSrc))
            flat.push(comment);
        }
      }
      return flat;
    }),
  );
  const pending = usePendingAnnotation((state) =>
    state.capture?.nodeId === nodeId ? state.capture : null,
  );
  return useMemo(() => {
    const toMark = (
      comment: Omit<QuotedComment, 'comment'>,
      key: string,
    ): AnnotationMark => ({
      key,
      quote: comment.quote,
      contextBefore: comment.contextBefore,
      contextAfter: comment.contextAfter,
      ...(comment.source?.kind === 'image'
        ? {
            src: comment.source.src,
            ...(comment.source.region ? { region: comment.source.region } : {}),
            ...(comment.source.page ? { page: comment.source.page } : {}),
          }
        : {}),
    });
    const marks = staged.map((comment) => toMark(comment, comment.draftId));
    if (pending) marks.push(toMark(pending.quote, 'pending'));
    return marks;
  }, [pending, staged]);
}
