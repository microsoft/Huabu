// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useEffect, useId, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { toast } from '@/components/Common/Toast';
import { useChatSession } from '@/hooks/useChatSession';
import useCanvasStore from '@/store/canvasStore';
import {
  selectThreadPendingAttachments,
  useChatStore,
} from '@/store/chatStore';
import { useHiddenSpacesStore } from '@/store/hiddenSpacesStore';
import { usePanelStore } from '@/store/panelStore';
import {
  ensureSpaceLoaded,
  useSpaceDocumentStore,
  useSpaceNodes,
} from '@/store/spaceDocumentStore';
import { useWorkspaceStore } from '@/store/workspaceStore';
import { buildSpaceNodeChatAttachment } from '@/utils/io/crossSpaceAttachment';

import type { Node } from '@xyflow/react';
import type { KeyboardEvent, RefObject } from 'react';

const MAX_OTHER_SPACES_EAGER_LOAD = 10;

export interface NodeMentionCandidate {
  node: Node;
  label: string;
  canvasId: string;
  spaceTitle?: string | null;
}

export function parseNodeMention(value: string, start: number, end = start) {
  if (start !== end || start < 0 || start > value.length) return null;
  const match =
    /(?:^|[\s([{"'，。！？：；、（【])@([^\s@,，。！？：；、()[\]{}]*)$/u.exec(
      value.slice(0, start),
    );
  if (!match) return null;
  const query = match[1];
  const tokenStart = start - query.length - 1;
  const suffix =
    /^[^\s@,，。！？：；、()[\]{}]*/u.exec(value.slice(start))?.[0] ?? '';
  return { start: tokenStart, end: start + suffix.length, query };
}

export function useNodeMentionTypeahead({
  value,
  onChange,
  onCommit,
  textareaRef,
  disabled,
}: {
  value: string;
  onChange: (value: string) => void;
  onCommit?: () => void;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const {
    canvasId: presentationCanvasId,
    ownerCanvasId: canvasId,
    threadId,
  } = useChatSession();
  const activeCanvasId = useCanvasStore((state) => state.canvasId);
  const isStudio = usePanelStore((state) => state.isStudio);
  const [selection, setSelection] = useState({ start: 0, end: 0 });
  const [focused, setFocused] = useState(false);
  const [composing, setComposing] = useState(false);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [highlight, setHighlight] = useState({ queryKey: '', index: 0 });
  const [otherSpacesExpanded, setOtherSpacesExpanded] = useState(false);
  const menuId = useId();
  const token = parseNodeMention(value, selection.start, selection.end);
  const queryKey = JSON.stringify([
    threadId,
    value,
    selection.start,
    selection.end,
  ]);
  const sessionMatchesPage =
    isStudio || !activeCanvasId || activeCanvasId === presentationCanvasId;
  const open =
    !disabled &&
    focused &&
    !composing &&
    !!canvasId &&
    sessionMatchesPage &&
    !!token &&
    dismissed !== queryKey;
  const query = token?.query ?? '';

  useEffect(() => {
    if (!open || !canvasId || activeCanvasId === canvasId) return;
    if (
      !activeCanvasId &&
      !useSpaceDocumentStore.getState().documents[canvasId]
    ) {
      return;
    }
    void ensureSpaceLoaded(canvasId);
  }, [activeCanvasId, canvasId, open]);

  const ownerNodes = useSpaceNodes(open ? canvasId : null);
  const primaryNodes = useCanvasStore((state) => (open ? state.nodes : null));
  const pooledDocuments = useSpaceDocumentStore((state) =>
    open ? state.documents : null,
  );
  const spaceTitles = useWorkspaceStore((state) => state.spaceTitles);
  const spaceSummaries = useWorkspaceStore((state) => state.spaceSummaries);
  const hiddenCanvasIds = useHiddenSpacesStore(
    (state) => state.hiddenCanvasIds,
  );

  const otherSpaceIds = useMemo(() => {
    if (!open || !canvasId) return [];
    const hiddenSet = new Set(hiddenCanvasIds);
    const candidateIds = new Set<string>();
    if (
      activeCanvasId &&
      activeCanvasId !== canvasId &&
      !hiddenSet.has(activeCanvasId)
    ) {
      candidateIds.add(activeCanvasId);
    }
    for (const id of Object.keys(pooledDocuments ?? {})) {
      if (id !== canvasId && !hiddenSet.has(id)) candidateIds.add(id);
    }
    for (const id of Object.keys(spaceTitles)) {
      if (id !== canvasId && !hiddenSet.has(id)) candidateIds.add(id);
    }
    return [...candidateIds].sort((a, b) => {
      const aUpdated = spaceSummaries[a]?.updatedAt ?? 0;
      const bUpdated = spaceSummaries[b]?.updatedAt ?? 0;
      return bUpdated - aUpdated;
    });
  }, [
    activeCanvasId,
    canvasId,
    hiddenCanvasIds,
    open,
    pooledDocuments,
    spaceSummaries,
    spaceTitles,
  ]);

  useEffect(() => {
    if (!open || !otherSpacesExpanded) return;
    for (const otherId of otherSpaceIds.slice(0, MAX_OTHER_SPACES_EAGER_LOAD)) {
      void ensureSpaceLoaded(otherId);
    }
  }, [open, otherSpaceIds, otherSpacesExpanded]);

  const localMatches = useMemo<NodeMentionCandidate[]>(() => {
    if (!open || !canvasId) return [];
    const needle = query.toLocaleLowerCase();
    const prefixes: NodeMentionCandidate[] = [];
    const substrings: NodeMentionCandidate[] = [];
    for (const node of ownerNodes) {
      const label =
        typeof node.data.label === 'string' && node.data.label.trim()
          ? node.data.label
          : t('node.untitled');
      const normalized = label.toLocaleLowerCase();
      if (normalized.startsWith(needle))
        prefixes.push({ node, label, canvasId });
      else if (normalized.includes(needle))
        substrings.push({ node, label, canvasId });
    }
    return prefixes.concat(substrings);
  }, [canvasId, open, ownerNodes, query, t]);

  const otherSpaceMatches = useMemo<NodeMentionCandidate[]>(() => {
    if (!open || !canvasId) return [];
    const needle = query.toLocaleLowerCase();
    const prefixes: NodeMentionCandidate[] = [];
    const substrings: NodeMentionCandidate[] = [];
    for (const otherId of otherSpaceIds) {
      const doc = pooledDocuments?.[otherId];
      const nodesForSpace =
        otherId === activeCanvasId
          ? (primaryNodes ?? [])
          : doc && !doc.isLoading && !doc.notFound
            ? doc.nodes
            : [];
      if (nodesForSpace.length === 0) continue;
      const spaceTitle =
        spaceTitles[otherId]?.trim() || doc?.title?.trim() || null;
      for (const node of nodesForSpace) {
        const label =
          typeof node.data.label === 'string' && node.data.label.trim()
            ? node.data.label
            : t('node.untitled');
        const normalized = label.toLocaleLowerCase();
        const spaceMatch =
          Boolean(needle) &&
          Boolean(spaceTitle?.toLocaleLowerCase().includes(needle));
        if (normalized.startsWith(needle)) {
          prefixes.push({ node, label, canvasId: otherId, spaceTitle });
        } else if (normalized.includes(needle) || spaceMatch) {
          substrings.push({ node, label, canvasId: otherId, spaceTitle });
        }
      }
    }
    return prefixes.concat(substrings);
  }, [
    activeCanvasId,
    canvasId,
    open,
    otherSpaceIds,
    pooledDocuments,
    primaryNodes,
    query,
    spaceTitles,
    t,
  ]);

  const matches = useMemo(
    () =>
      otherSpacesExpanded
        ? localMatches.concat(otherSpaceMatches)
        : localMatches,
    [localMatches, otherSpaceMatches, otherSpacesExpanded],
  );
  const hasOtherSpaces =
    otherSpaceIds.length > 0 || otherSpaceMatches.length > 0;
  const activeIndex = Math.min(
    highlight.queryKey === queryKey ? highlight.index : 0,
    Math.max(0, matches.length - 1),
  );

  function syncCaret() {
    const textarea = textareaRef.current;
    if (!textarea) return;
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    setSelection((previous) =>
      previous.start === start && previous.end === end
        ? previous
        : { start, end },
    );
  }

  async function accept(index: number) {
    const item = matches[index];
    if (!item || !token) return;
    const { node, label, canvasId: itemCanvasId } = item;
    const isCrossSpace = Boolean(itemCanvasId && itemCanvasId !== canvasId);
    const state = useChatStore.getState();
    const alreadyPending = selectThreadPendingAttachments(state, threadId).some(
      (attachment) => {
        const attCanvasId = attachment.originCanvasId || canvasId;
        return (
          attachment.originNodeId === node.id &&
          attCanvasId === itemCanvasId &&
          (isCrossSpace || (!attachment.content && !attachment.url))
        );
      },
    );
    try {
      if (!alreadyPending) {
        state.addPendingAttachment(
          threadId,
          isCrossSpace
            ? await buildSpaceNodeChatAttachment(node, itemCanvasId, canvasId)
            : {
                type: 'text',
                source: 'selection',
                originNodeId: node.id,
                label,
              },
        );
      }
      // PDF hydration must not overwrite edits made while its text was loading.
      if (textareaRef.current && textareaRef.current.value !== value) {
        onCommit?.();
        return;
      }
      const replacement = `@${label} `;
      const next =
        value.slice(0, token.start) +
        replacement +
        value.slice(token.end).replace(/^ /, '');
      const caret = token.start + replacement.length;
      onChange(next);
      onCommit?.();
      setDismissed(queryKey);
      setSelection({ start: caret, end: caret });
      requestAnimationFrame(() => {
        const textarea = textareaRef.current;
        if (!textarea) return;
        textarea.focus({ preventScroll: true });
        // Anything typed before this frame has already moved the caret; putting
        // it back here would send the following keystrokes into the middle of
        // the text. Restore it only while the text is still the accepted one
        // (or has not been rendered yet).
        if (textarea.value === next || textarea.value === value)
          textarea.setSelectionRange(caret, caret);
      });
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), {
        tone: 'danger',
      });
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (
      !open ||
      event.nativeEvent.isComposing ||
      event.nativeEvent.keyCode === 229
    )
      return false;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setDismissed(queryKey);
      return true;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (matches.length) {
        const delta = event.key === 'ArrowDown' ? 1 : -1;
        setHighlight({
          queryKey,
          index: (activeIndex + delta + matches.length) % matches.length,
        });
      }
      return true;
    }
    if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
      if (event.key === 'Tab' && (event.shiftKey || !matches.length)) {
        setDismissed(queryKey);
        return false;
      }
      event.preventDefault();
      if (matches.length) void accept(activeIndex);
      return true;
    }
    return false;
  }

  return {
    open,
    query,
    matches,
    localMatchCount: localMatches.length,
    otherSpaceMatchCount: otherSpaceMatches.length,
    hasOtherSpaces,
    otherSpacesExpanded,
    toggleOtherSpaces: () => setOtherSpacesExpanded((prev) => !prev),
    activeIndex,
    menuId,
    activeOptionId:
      open && matches.length ? `${menuId}-${activeIndex}` : undefined,
    accept,
    handleKeyDown,
    syncCaret,
    onFocus: () => {
      setFocused(true);
      syncCaret();
    },
    onBlur: () => setFocused(false),
    onCompositionStart: () => setComposing(true),
    onCompositionEnd: () => {
      setComposing(false);
      syncCaret();
    },
    highlight: (index: number) => setHighlight({ queryKey, index }),
  };
}
