// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { MessageSquare } from 'lucide-react';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/Common/Button';
import { toast } from '@/components/Common/Toast';
import { createQuestionNode } from '@/components/Nodes/question/questionCompose';
import { adoptStagedConversation } from '@/components/Panels/Canvas/annotate/annotationMarkStore';
import { InkAgentDestinationPicker } from '@/components/Panels/Canvas/FloatingToolbars/InkAgentDestinationPicker';
import {
  retainedRequestId,
  sendToSpaceAssistant,
} from '@/components/Panels/Canvas/spaceAssistantDispatch';
import { useAcpProfiles } from '@/hooks/useAcpProfiles';
import { useOptionalChatSession } from '@/hooks/useChatSession';
import {
  commentDestinationTitle,
  useCommentDestination,
} from '@/hooks/useCommentDestination';
import {
  getDefaultAgentBinding,
  rememberConversationAgentBinding,
} from '@/store/acpProfilesStore';
import useCanvasStore from '@/store/canvasStore';
import { selectThreadLastAction, useChatStore } from '@/store/chatStore';
import {
  conversationViewForNode,
  resolveConversationOwnerSource,
} from '@/store/conversationOwner';
import { createConversation } from '@/store/conversationPreparation';
import { usePanelStore } from '@/store/panelStore';
import { openPreviewNode } from '@/store/previewWorkspace/actions';
import { useSpaceAssistantEnabled } from '@/store/spaceAssistantStore';
import {
  addSpaceNode,
  useSpaceCanWrite,
  useSpaceNodes,
} from '@/store/spaceDocumentStore';
import { releaseAnchor } from '@/utils/pointerAnchor';

import { FragmentCommentPopover } from './AIMessage/FragmentCommentPopover';
import {
  resolveChatSessionForThread,
  revealQuotedCommentDraft,
  sendQuotedCommentDirect,
} from './quotedCommentNotification';

import type { QuotedCommentDestinationTarget } from './quotedCommentNotification';
import type {
  InkAgentConversationOption,
  InkAgentOtherSpaceConversationOption,
} from '@/components/Panels/Canvas/FloatingToolbars/InkAgentDestinationPicker';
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

function cloneLiveRange(doc: Document): Range | undefined {
  const selection = doc.getSelection();
  return selection && selection.rangeCount === 1 && !selection.isCollapsed
    ? selection.getRangeAt(0).cloneRange()
    : undefined;
}

export function SelectionCommentAction({
  canvasId,
  threadId,
  boundary,
  capture,
  selectionRect,
  onDismiss,
  onEditingChange,
}: {
  canvasId: string;
  threadId?: string;
  boundary?: HTMLElement | null;
  capture: () => Omit<QuotedComment, 'comment'> | null;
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
    rect?: DOMRect;
  } | null>(null);
  const pendingTapSnapshotRef = useRef<{
    quote: Omit<QuotedComment, 'comment'> | null;
    passage?: DOMRect;
    range?: Range;
  } | null>(null);
  const staged = useRef(false);
  const dismiss = () => {
    setSnapshot(null);
    onEditingChange(false);
    onDismiss();
  };
  if (snapshot) {
    const props = {
      boundary,
      selection: {
        text: snapshot.quote.quote,
        contextBefore: snapshot.quote.contextBefore,
        contextAfter: snapshot.quote.contextAfter,
        position: snapshot.position,
        domRange: snapshot.range,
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
        boundary={boundary}
        quote={snapshot.quote}
        position={snapshot.position}
        range={snapshot.range}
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
      onPointerDown={(event) => {
        if (event.pointerType === 'mouse') {
          pendingTapSnapshotRef.current = null;
          return;
        }
        // Snapshot the live selection on touch/pen press before the browser
        // can blur or collapse the page selection prior to `click`.
        pendingTapSnapshotRef.current = {
          quote: capture(),
          passage: selectionRect ?? liveSelectionRect(),
          range: cloneLiveRange(event.currentTarget.ownerDocument),
        };
      }}
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => {
        const tapSnapshot = pendingTapSnapshotRef.current;
        pendingTapSnapshotRef.current = null;
        const quote = capture() ?? tapSnapshot?.quote ?? null;
        if (!quote) {
          toast(t('messages.commentSelectionUnavailable'), { tone: 'warning' });
          return;
        }
        const passage =
          selectionRect ?? liveSelectionRect() ?? tapSnapshot?.passage;
        const rect = passage ?? event.currentTarget.getBoundingClientRect();
        staged.current = false;
        // Taken now: focus moving into the form clears the page's selection.
        const range =
          cloneLiveRange(event.currentTarget.ownerDocument) ??
          tapSnapshot?.range;
        setSnapshot({
          quote,
          position: { x: rect.left, y: rect.bottom },
          // The toolbar is hidden while the form is open; the form takes the
          // place it had, anchored by the same rule.
          rect: releaseAnchor(passage),
          range,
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
  boundary,
  quote,
  position,
  selectionRect,
  onDismiss,
  range,
}: {
  canvasId: string;
  boundary?: HTMLElement | null;
  quote: Omit<QuotedComment, 'comment'>;
  position: { x: number; y: number };
  /** The selected passage, kept marked while the form is open. */
  range?: Range;
  selectionRect?: DOMRect;
  onDismiss: () => void;
}) {
  const { t } = useTranslation();
  const target = useCommentDestination(
    canvasId,
    quote.source && 'nodeId' in quote.source ? quote.source.nodeId : undefined,
  );
  const staged = useRef(false);
  const [newChoice, setNewChoice] = useState<AgentChoice | null>(null);
  const profiles = useAcpProfiles();
  const isStudio = usePanelStore((state) => state.isStudio);
  const canWrite = useSpaceCanWrite(canvasId || null);
  const nodes = useSpaceNodes(canvasId || null);
  const [error, setError] = useState(false);
  // The Space Assistant is a destination for a Space the person can write to.
  const spaceAssistantOffered =
    useSpaceAssistantEnabled() && !!canvasId && canWrite;
  const [toSpace, setToSpace] = useState(false);
  // A comment is on its way to the Space Assistant: the form is not edited meanwhile.
  const [sending, setSending] = useState(false);
  // Kept for a comment sent again after an answer was lost.
  const spaceRequest = useRef<{ key: string; id: string } | null>(null);
  const spaceChosen = toSpace && spaceAssistantOffered;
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
  const otherSpaceConversations: InkAgentOtherSpaceConversationOption[] =
    target.otherSpaceCandidates.map((item) => ({
      canvasId: item.canvasId,
      spaceTitle: item.spaceTitle?.trim() || t('canvasList.untitled'),
      nodeId: item.nodeId,
      title: item.title || t('messages.commentUntitledDestination'),
      binding: item.agentBinding ?? { kind: 'internal' },
      mode: item.agentMode ?? 'ask',
      fallbackIcon: item.agentIcon,
      disabledReason: item.available
        ? undefined
        : {
            kind: 'unavailable' as const,
            message: t('messages.commentDestinationUnavailable'),
          },
    }));
  const unavailable =
    !target.scopeValid || (!!target.destination && !target.available);
  const isCrossSpaceSelected = Boolean(
    target.destination?.canvasId && target.destination.canvasId !== canvasId,
  );
  const selected = !isCrossSpaceSelected
    ? target.candidates.find(
        (item) =>
          item.nodeId === target.destination?.nodeId &&
          item.threadId === target.destination.threadId,
      )
    : undefined;
  const selectedOther = isCrossSpaceSelected
    ? target.otherSpaceCandidates.find(
        (item) =>
          item.canvasId === target.destination?.canvasId &&
          item.nodeId === target.destination.nodeId &&
          item.threadId === target.destination.threadId,
      )
    : undefined;
  const issue = target.error || profiles.error;

  function rejectDestination() {
    setError(true);
    toast(t('messages.commentDestinationUnavailable'), { tone: 'warning' });
  }

  function normalizeQuoteForDestination(
    destinationCanvasId: string,
    staging: Omit<QuotedComment, 'comment'>,
  ): Omit<QuotedComment, 'comment'> {
    if (
      staging.source?.kind === 'file-reference' &&
      !staging.source.canvasId &&
      destinationCanvasId
    ) {
      return {
        ...staging,
        source: { ...staging.source, canvasId: destinationCanvasId },
      };
    }
    return staging;
  }

  /** The destination this form would submit to, or null after rejecting it. */
  function checkDestination() {
    const destination = target.destination;
    const agentChoice = newChoice;
    const profileId =
      agentChoice?.binding.kind === 'external'
        ? agentChoice.binding.profileId
        : null;
    if (
      !target.isCurrent() ||
      (!destination &&
        (!canvasId ||
          !agentChoice ||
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
    createdOwnerDestination?: { nodeId: string; threadId: string };
  } | null {
    const checked = checkDestination();
    if (!checked) return null;
    const { agentChoice, view } = checked;
    if (view) {
      const { threadId, canvasId: ownerCanvasId } = view.conversationOwner;
      const candidate = target.candidates.find(
        (item) =>
          ownerCanvasId === canvasId &&
          item.nodeId === view.conversationOwner.nodeId &&
          item.threadId === threadId,
      );
      const otherCandidate = target.otherSpaceCandidates.find(
        (item) =>
          item.canvasId === ownerCanvasId &&
          item.nodeId === view.conversationOwner.nodeId &&
          item.threadId === threadId,
      );
      const title = candidate
        ? commentDestinationTitle(
            candidate,
            target.candidates,
            t('messages.commentUntitledDestination'),
          )
        : otherCandidate?.title || t('messages.commentUntitledDestination');
      return {
        session: {
          threadId,
          canvasId: canvasId || ownerCanvasId,
          ownerCanvasId,
          conversationView: view,
        },
        mode: selectThreadLastAction(useChatStore.getState(), threadId),
        destinationTarget: { kind: 'agent', view, title },
      };
    }
    if (!agentChoice || !canvasId) {
      rejectDestination();
      return null;
    }
    const { binding, mode } = agentChoice;
    const title =
      binding.kind === 'external'
        ? (profiles.profiles.find((profile) => profile.id === binding.profileId)
            ?.alias ??
          binding.alias ??
          t('messages.commentUntitledDestination'))
        : t(mode === 'operate' ? 'chat.modeAgent' : 'chat.modeChat');

    if (isStudio && canWrite) {
      let addedId: string | undefined;
      const created = createQuestionNode({
        canvasId,
        binding,
        mode,
        addNode: (input) => {
          addedId = addSpaceNode(canvasId, input);
        },
      });
      if (addedId) {
        rememberConversationAgentBinding(binding);
        openPreviewNode(created.nodeId, {
          canvasId,
          transient: false,
          focusEditor: false,
          userInitiated: true,
        });
        return {
          session: {
            threadId: created.threadId,
            canvasId,
            ownerCanvasId: canvasId,
            conversationView: created.conversationView,
          },
          mode,
          destinationTarget: {
            kind: 'agent',
            view: created.conversationView,
            title,
          },
          createdOwnerDestination: {
            nodeId: created.nodeId,
            threadId: created.threadId,
          },
        };
      }
    }

    const threadId = createConversation({ canvasId, ...agentChoice });
    rememberConversationAgentBinding(binding);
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

  /** Send the comment to the Space Assistant, which picks or starts the Agent. */
  function commitSpace(
    comment: string,
    staging: Omit<QuotedComment, 'comment'>,
  ): boolean {
    // A form kept across a Space or Workspace visit change must not send its quote.
    if (!target.isCurrent()) {
      rejectDestination();
      return false;
    }
    let agentBinding;
    try {
      agentBinding = getDefaultAgentBinding();
    } catch (failure) {
      toast(failure instanceof Error ? failure.message : String(failure), {
        tone: 'danger',
      });
      return false;
    }
    const quoted = normalizeQuoteForDestination(canvasId, staging);
    const source = quoted.source;
    // The form stays until the Server has the message, so a comment it did not
    // take is still there to send again.
    spaceRequest.current = retainedRequestId(
      spaceRequest.current,
      JSON.stringify([canvasId, quoted, comment]),
    );
    setSending(true);
    void sendToSpaceAssistant({
      canvasId,
      requestId: spaceRequest.current.id,
      turn: {
        inputKind: 'text',
        content: '',
        quotedComments: [{ ...quoted, comment }],
      },
      sourceNodeIds:
        source && 'nodeId' in source && source.nodeId ? [source.nodeId] : [],
      agentBinding,
    }).then((accepted) => {
      if (accepted) onDismiss();
      else {
        staged.current = false;
        setSending(false);
      }
    });
    return true;
  }

  function commitStage(
    comment: string,
    staging: Omit<QuotedComment, 'comment'>,
  ): boolean {
    const resolved = resolveSubmissionDestination();
    if (!resolved) return false;
    const { session, destinationTarget, createdOwnerDestination } = resolved;
    const normalizedQuote = normalizeQuoteForDestination(
      session.ownerCanvasId,
      staging,
    );
    useChatStore
      .getState()
      .addQuotedComment(session.threadId, { ...normalizedQuote, comment });
    target.rememberStaged(session.threadId, createdOwnerDestination);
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
    const { session, mode, destinationTarget, createdOwnerDestination } =
      resolved;
    const normalizedQuote = normalizeQuoteForDestination(
      session.ownerCanvasId,
      staging,
    );
    target.rememberStaged(session.threadId, createdOwnerDestination);
    onDismiss();
    void sendQuotedCommentDirect({
      session,
      mode,
      quotedComment: { ...normalizedQuote, comment },
      destination: destinationTarget,
    });
    return true;
  }

  const stage = (comment: string) => {
    if (!comment.trim() || staged.current) return;
    staged.current = spaceChosen
      ? commitSpace(comment, quote)
      : commitStage(comment, quote);
  };
  const send = (comment: string) => {
    if (!comment.trim() || staged.current) return;
    staged.current = spaceChosen
      ? commitSpace(comment, quote)
      : commitSend(comment, quote);
  };

  return (
    <FragmentCommentPopover
      boundary={boundary}
      selection={{
        text: quote.quote,
        contextBefore: quote.contextBefore,
        contextAfter: quote.contextAfter,
        position,
        domRange: range,
        selectionRect,
      }}
      onDismiss={onDismiss}
      onAdd={stage}
      onSend={send}
      sendOnly={spaceChosen}
      busy={sending}
      addDisabled={
        !spaceChosen &&
        (target.loading || unavailable || (!target.destination && !newChoice))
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
        otherSpaceConversations={otherSpaceConversations}
        selectedOtherSpaceKey={
          selectedOther
            ? `${selectedOther.canvasId}:${selectedOther.nodeId}`
            : undefined
        }
        hasOtherSpaces={target.hasOtherSpaces}
        otherSpacesExpanded={target.otherSpacesExpanded}
        otherSpacesLoading={target.otherSpacesLoading}
        hideNewConversation={!canvasId}
        unresolved={
          !spaceChosen &&
          (target.loading || unavailable || (!target.destination && !newChoice))
        }
        spaceAssistant={
          spaceAssistantOffered
            ? { selected: spaceChosen, onSelect: () => setToSpace(true) }
            : undefined
        }
        loading={target.loading}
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
        menuOffset={{ x: -22, y: 30 }}
        menuClassName="w-80 max-w-[calc(100vw-24px)]"
        unavailableReason={
          !spaceChosen && (issue || unavailable || error)
            ? {
                kind: 'unavailable',
                message: issue
                  ? t('messages.commentDestinationFailed')
                  : t('messages.commentDestinationUnavailable'),
              }
            : undefined
        }
        onNewConversation={(next) => {
          setToSpace(false);
          target.choose(null);
          setNewChoice(next);
          setError(false);
        }}
        onContinueConversation={(nodeId) => {
          setToSpace(false);
          const item = target.candidates.find(
            (entry) => entry.nodeId === nodeId,
          );
          if (item) {
            target.choose({ nodeId, threadId: item.threadId });
            setNewChoice(null);
            setError(false);
          } else rejectDestination();
        }}
        onToggleOtherSpaces={target.toggleOtherSpaces}
        onContinueOtherSpaceConversation={(otherCanvasId, nodeId) => {
          setToSpace(false);
          const item = target.otherSpaceCandidates.find(
            (entry) =>
              entry.canvasId === otherCanvasId && entry.nodeId === nodeId,
          );
          if (item) {
            target.choose({
              canvasId: otherCanvasId,
              nodeId,
              threadId: item.threadId,
            });
            setNewChoice(null);
            setError(false);
          } else rejectDestination();
        }}
        onRefreshProfiles={() => {
          if (target.error) target.retry();
          return profiles.refresh();
        }}
      />
      {(!spaceChosen && (unavailable || error)) || !target.scopeValid ? (
        <p role="alert" className="text-danger text-xs">
          {t('messages.commentDestinationUnavailable')}
        </p>
      ) : null}
    </FragmentCommentPopover>
  );
}
