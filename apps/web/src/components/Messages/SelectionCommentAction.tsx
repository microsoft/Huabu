// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { MessageSquare } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/Common/Button';
import { toast } from '@/components/Common/Toast';
import { adoptStagedConversation } from '@/components/Panels/Canvas/annotate/annotationMarkStore';
import { InkAgentDestinationPicker } from '@/components/Panels/Canvas/FloatingToolbars/InkAgentDestinationPicker';
import { useAcpProfiles } from '@/hooks/useAcpProfiles';
import { useOptionalChatSession } from '@/hooks/useChatSession';
import {
  commentDestinationTitle,
  useCommentDestination,
} from '@/hooks/useCommentDestination';
import { rememberConversationAgentBinding } from '@/store/acpProfilesStore';
import useCanvasStore from '@/store/canvasStore';
import { selectThreadLastAction, useChatStore } from '@/store/chatStore';
import {
  conversationViewForNode,
  resolveConversationOwnerSource,
} from '@/store/conversationOwner';
import { createConversation } from '@/store/conversationPreparation';
import { usePanelStore } from '@/store/panelStore';

import { FragmentCommentPopover } from './AIMessage/FragmentCommentPopover';
import {
  resolveChatSessionForThread,
  revealQuotedCommentDraft,
  sendQuotedCommentDirect,
} from './quotedCommentNotification';

import type { QuotedCommentDestinationTarget } from './quotedCommentNotification';
import type { InkAgentConversationOption } from '@/components/Panels/Canvas/FloatingToolbars/InkAgentDestinationPicker';
import type { AgentChoice } from '@/components/Panels/ChatPanel/agentMenu';
import type { ChatSession } from '@/hooks/useChatSession';
import type { AgentMode, QuotedComment } from '@huabu/shared';

import '@/components/Panels/Canvas/FloatingToolbars/NodeToolbar.css';

/** Bounds of the live text selection, or undefined when nothing is selected. */
function liveSelectionRect(): DOMRect | undefined {
  const selection = window.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return undefined;
  const rect = selection.getRangeAt(0).getBoundingClientRect();
  return rect.width > 0 || rect.height > 0 ? rect : undefined;
}

export function SelectionCommentAction({
  canvasId,
  threadId,
  capture,
  highlightRoot,
  selectionRect,
  onDismiss,
  onEditingChange,
}: {
  canvasId: string;
  threadId?: string;
  capture: () => Omit<QuotedComment, 'comment'> | null;
  /** The part of the page the passage lives in; found from the selection if absent. */
  highlightRoot?: Element | null;
  /** Bounds of the selected passage; defaults to the live DOM selection. */
  selectionRect?: DOMRect;
  onDismiss: () => void;
  onEditingChange: (editing: boolean) => void;
}) {
  const { t } = useTranslation();
  const chatSession = useOptionalChatSession();
  const [snapshot, setSnapshot] = useState<{
    quote: Omit<QuotedComment, 'comment'>;
    position: { x: number; y: number };
    /** The selected passage, so it stays marked while the form is open. */
    range?: Range;
    root?: Element | null;
    rect?: DOMRect;
  } | null>(null);
  const staged = useRef(false);
  const dismiss = () => {
    setSnapshot(null);
    onEditingChange(false);
    onDismiss();
  };
  if (snapshot) {
    const props = {
      selection: {
        text: snapshot.quote.quote,
        contextBefore: snapshot.quote.contextBefore,
        contextAfter: snapshot.quote.contextAfter,
        position: snapshot.position,
        domRange: snapshot.range,
        highlightRoot: snapshot.root,
        selectionRect: snapshot.rect,
      },
      onDismiss: dismiss,
    };
    return threadId ? (
      <FragmentCommentPopover
        {...props}
        onAdd={(comment) => {
          if (!comment.trim() || staged.current) return;
          if (useCanvasStore.getState().pendingForkThreadIds[threadId]) {
            toast(t('messages.commentDestinationUnavailable'), {
              tone: 'warning',
            });
            return;
          }
          staged.current = true;
          useChatStore
            .getState()
            .addQuotedComment(threadId, { ...snapshot.quote, comment });
          dismiss();
          usePanelStore.getState().requestFocusChatInput(threadId);
        }}
        onSend={(comment) => {
          if (!comment.trim() || staged.current) return;
          if (useCanvasStore.getState().pendingForkThreadIds[threadId]) {
            toast(t('messages.commentDestinationUnavailable'), {
              tone: 'warning',
            });
            return;
          }
          const session =
            chatSession && chatSession.threadId === threadId
              ? chatSession
              : resolveChatSessionForThread(canvasId, threadId);
          const mode = selectThreadLastAction(
            useChatStore.getState(),
            threadId,
          );
          staged.current = true;
          dismiss();
          void sendQuotedCommentDirect({
            session,
            mode,
            quotedComment: { ...snapshot.quote, comment },
          });
        }}
      />
    ) : (
      <DocumentCommentEditor
        canvasId={canvasId}
        quote={snapshot.quote}
        position={snapshot.position}
        range={snapshot.range}
        rangeRoot={snapshot.root}
        selectionRect={snapshot.rect}
        onDismiss={dismiss}
      />
    );
  }
  return (
    <Button
      variant="ghost"
      size="sm"
      iconOnly
      title={t('messages.commentSelection')}
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => {
        const quote = capture();
        if (!quote) {
          toast(t('messages.commentSelectionUnavailable'), { tone: 'warning' });
          return;
        }
        const passage = selectionRect ?? liveSelectionRect();
        const rect = passage ?? event.currentTarget.getBoundingClientRect();
        staged.current = false;
        // Taken now: focus moving into the form clears the page's selection.
        const selection = event.currentTarget.ownerDocument.getSelection();
        const range =
          selection && selection.rangeCount === 1 && !selection.isCollapsed
            ? selection.getRangeAt(0).cloneRange()
            : undefined;
        const origin = range?.commonAncestorContainer;
        setSnapshot({
          quote,
          position: { x: rect.left, y: rect.bottom },
          rect: passage,
          range,
          root:
            highlightRoot ??
            (origin instanceof Element
              ? origin
              : origin?.parentElement
            )?.closest('.ProseMirror'),
        });
        onEditingChange(true);
      }}
    >
      <MessageSquare />
    </Button>
  );
}

/**
 * The quotation/comment form with its destination picker, for a passage
 * captured outside a conversation. Confirming stages the comment in the
 * chosen conversation's draft (or sends it at once) and reveals that
 * conversation.
 */
export function DocumentCommentEditor({
  canvasId,
  quote,
  position,
  selectionRect,
  onDismiss,
  prepareQuote,
  range,
  rangeRoot,
}: {
  canvasId: string;
  quote: Omit<QuotedComment, 'comment'>;
  position: { x: number; y: number };
  /** The selected passage, kept marked while the form is open. */
  range?: Range;
  rangeRoot?: Element | null;
  selectionRect?: DOMRect;
  onDismiss: () => void;
  /**
   * Finishes evidence that is costly to produce, such as uploaded visuals,
   * once the user confirms. Resolving to null rejects the confirmation and
   * keeps the form open; `quote` is still what the form displays.
   */
  prepareQuote?: () => Promise<Omit<QuotedComment, 'comment'> | null>;
}) {
  const { t } = useTranslation();
  const target = useCommentDestination(canvasId);
  const staged = useRef(false);
  const [newChoice, setNewChoice] = useState<AgentChoice | null>(null);
  const profiles = useAcpProfiles();
  const nodes = useCanvasStore((state) => state.nodes);
  const [error, setError] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const conversations: InkAgentConversationOption[] = target.candidates.flatMap(
    (item) => {
      const node = nodes.find((entry) => entry.id === item.nodeId);
      if (!node || node.type !== 'question') return [];
      const source = resolveConversationOwnerSource(
        canvasId,
        nodes,
        conversationViewForNode(node, canvasId),
      );
      return [
        {
          nodeId: item.nodeId,
          title: commentDestinationTitle(
            item,
            target.candidates,
            t('messages.commentUntitledDestination'),
          ),
          binding: source?.agentBinding ?? { kind: 'internal' },
          mode: source?.agentMode ?? 'ask',
          fallbackIcon: source?.agentIcon,
          disabledReason: item.available
            ? undefined
            : {
                kind: 'unavailable' as const,
                message: t('messages.commentDestinationUnavailable'),
              },
        },
      ];
    },
  );
  const unavailable =
    !target.scopeValid || (!!target.destination && !target.available);
  const selected = target.candidates.find(
    (item) =>
      item.nodeId === target.destination?.nodeId &&
      item.threadId === target.destination.threadId,
  );
  const issue = target.error || profiles.error;

  function rejectDestination() {
    setError(true);
    toast(t('messages.commentDestinationUnavailable'), { tone: 'warning' });
  }

  /** The destination this form would submit to, or null after rejecting it. */
  function checkDestination() {
    const destination = target.destination;
    const agentChoice = newChoice;
    const canvas = useCanvasStore.getState();
    const profileId =
      agentChoice?.binding.kind === 'external'
        ? agentChoice.binding.profileId
        : null;
    if (
      !target.isCurrent() ||
      canvas.canvasId !== canvasId ||
      (!destination &&
        (!agentChoice ||
          (profileId !== null &&
            (profiles.error ||
              !profiles.loaded ||
              !profiles.profiles.some((profile) => profile.id === profileId)))))
    ) {
      rejectDestination();
      return null;
    }
    const view = target.resolve();
    if (destination && !view) {
      rejectDestination();
      return null;
    }
    return { agentChoice, view };
  }

  function resolveSubmissionDestination(): {
    session: ChatSession;
    mode: AgentMode;
    destinationTarget: QuotedCommentDestinationTarget;
  } | null {
    const checked = checkDestination();
    if (!checked) return null;
    const { agentChoice, view } = checked;
    if (view) {
      const { threadId } = view.conversationOwner;
      const candidate = target.candidates.find(
        (item) =>
          item.nodeId === view.conversationOwner.nodeId &&
          item.threadId === threadId,
      );
      const title = candidate
        ? commentDestinationTitle(
            candidate,
            target.candidates,
            t('messages.commentUntitledDestination'),
          )
        : t('messages.commentUntitledDestination');
      return {
        session: {
          threadId,
          canvasId,
          ownerCanvasId: view.conversationOwner.canvasId,
          conversationView: view,
        },
        mode: selectThreadLastAction(useChatStore.getState(), threadId),
        destinationTarget: { kind: 'agent', view, title },
      };
    }
    if (!agentChoice) {
      rejectDestination();
      return null;
    }
    const { binding, mode } = agentChoice;
    const threadId = createConversation({ canvasId, ...agentChoice });
    rememberConversationAgentBinding(binding);
    const title =
      binding.kind === 'external'
        ? (profiles.profiles.find((profile) => profile.id === binding.profileId)
            ?.alias ??
          binding.alias ??
          t('messages.commentUntitledDestination'))
        : t(mode === 'operate' ? 'chat.modeAgent' : 'chat.modeChat');
    return {
      session: {
        threadId,
        canvasId,
        ownerCanvasId: canvasId,
        conversationView: null,
      },
      mode,
      destinationTarget: { kind: 'chat', canvasId, threadId, title },
    };
  }

  function commitStage(
    comment: string,
    staging: Omit<QuotedComment, 'comment'>,
  ): boolean {
    const resolved = resolveSubmissionDestination();
    if (!resolved) return false;
    const { session, destinationTarget } = resolved;
    useChatStore
      .getState()
      .addQuotedComment(session.threadId, { ...staging, comment });
    target.rememberStaged(session.threadId);
    adoptStagedConversation(session.threadId);
    onDismiss();
    revealQuotedCommentDraft(destinationTarget);
    return true;
  }

  function commitSend(
    comment: string,
    staging: Omit<QuotedComment, 'comment'>,
  ): boolean {
    const resolved = resolveSubmissionDestination();
    if (!resolved) return false;
    const { session, mode, destinationTarget } = resolved;
    target.rememberStaged(session.threadId);
    onDismiss();
    void sendQuotedCommentDirect({
      session,
      mode,
      quotedComment: { ...staging, comment },
      destination: destinationTarget,
    });
    return true;
  }

  /** Stages or sends once any evidence the quotation still needs is ready. */
  function submit(
    comment: string,
    commit: (
      comment: string,
      staging: Omit<QuotedComment, 'comment'>,
    ) => boolean,
  ) {
    if (!comment.trim() || staged.current) return;
    if (!prepareQuote) {
      staged.current = commit(comment, quote);
      return;
    }
    // Reject an unusable destination before producing the evidence.
    if (!checkDestination()) return;
    staged.current = true;
    setPreparing(true);
    void prepareQuote()
      .catch(() => null)
      .then((prepared) => {
        if (!mounted.current) return;
        setPreparing(false);
        if (!prepared) {
          staged.current = false;
          toast(t('messages.commentEvidenceFailed'), { tone: 'warning' });
          return;
        }
        staged.current = commit(comment, prepared);
      });
  }

  const stage = (comment: string) => submit(comment, commitStage);
  const send = (comment: string) => submit(comment, commitSend);

  return (
    <FragmentCommentPopover
      selection={{
        text: quote.quote,
        contextBefore: quote.contextBefore,
        contextAfter: quote.contextAfter,
        position,
        domRange: range,
        highlightRoot: rangeRoot,
        selectionRect,
      }}
      onDismiss={onDismiss}
      onAdd={stage}
      onSend={send}
      addDisabled={
        preparing ||
        target.loading ||
        unavailable ||
        (!target.destination && !newChoice)
      }
    >
      {target.temporary ? (
        <p role="status" className="text-fg-muted text-xs">
          {t('messages.commentTemporaryDestination')}
        </p>
      ) : null}
      <InkAgentDestinationPicker
        binding={newChoice?.binding ?? null}
        mode={newChoice?.mode ?? 'operate'}
        profiles={profiles.profiles}
        conversations={conversations}
        selectedNodeId={selected?.nodeId}
        unresolved={
          target.loading || unavailable || (!target.destination && !newChoice)
        }
        loading={target.loading}
        // The evidence is made for the destination chosen at confirmation.
        disabled={preparing}
        builtInModes={['operate', 'ask']}
        menuLabel={t('messages.commentDestination')}
        // The picker sits under the comment field, so its tooltip goes below
        // rather than over what is being typed.
        tooltipPlacement="bottom"
        // The menu is as wide as the panel and starts at its left edge, just
        // below it: the trigger sits 5px inside the panel's left edge (4px
        // plus the border) and 12px above its bottom edge, and the menu keeps
        // 8px from the panel.
        menuAlign="bottom-left"
        menuOffset={{ x: -13, y: 21 }}
        menuClassName="w-80 max-w-[calc(100vw-24px)]"
        unavailableReason={
          issue || unavailable || error
            ? {
                kind: 'unavailable',
                message: issue
                  ? t('messages.commentDestinationFailed')
                  : t('messages.commentDestinationUnavailable'),
              }
            : undefined
        }
        onNewConversation={(next) => {
          target.choose(null);
          setNewChoice(next);
          setError(false);
        }}
        onContinueConversation={(nodeId) => {
          const item = target.candidates.find(
            (entry) => entry.nodeId === nodeId,
          );
          if (item) {
            target.choose({ nodeId, threadId: item.threadId });
            setNewChoice(null);
            setError(false);
          } else rejectDestination();
        }}
        onRefreshProfiles={() => {
          if (target.error) target.retry();
          return profiles.refresh();
        }}
      />
      {unavailable || error ? (
        <p role="alert" className="text-danger text-xs">
          {t('messages.commentDestinationUnavailable')}
        </p>
      ) : null}
    </FragmentCommentPopover>
  );
}
