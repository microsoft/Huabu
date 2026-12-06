// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { MessageSquare } from 'lucide-react';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/Common/Button';
import { toast } from '@/components/Common/Toast';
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

export function SelectionCommentAction({
  canvasId,
  threadId,
  chatSession,
  mode,
  capture,
  onDismiss,
  onEditingChange,
}: {
  canvasId: string;
  threadId?: string;
  chatSession?: ChatSession;
  mode?: AgentMode;
  capture: () => Omit<QuotedComment, 'comment'> | null;
  onDismiss: () => void;
  onEditingChange: (editing: boolean) => void;
}) {
  const { t } = useTranslation();
  const fallbackChatSession = useOptionalChatSession();
  const resolvedChatSession = chatSession ?? fallbackChatSession;
  const [snapshot, setSnapshot] = useState<{
    quote: Omit<QuotedComment, 'comment'>;
    position: { x: number; y: number };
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
            resolvedChatSession && resolvedChatSession.threadId === threadId
              ? resolvedChatSession
              : resolveChatSessionForThread(canvasId, threadId);
          const resolvedMode = mode ?? selectThreadLastAction(
            useChatStore.getState(),
            threadId,
          );
          staged.current = true;
          dismiss();
          void sendQuotedCommentDirect({
            session,
            mode: resolvedMode,
            quotedComment: { ...snapshot.quote, comment },
          });
        }}
      />
    ) : (
      <DocumentCommentEditor
        canvasId={canvasId}
        quote={snapshot.quote}
        position={snapshot.position}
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
        const rect = event.currentTarget.getBoundingClientRect();
        staged.current = false;
        setSnapshot({ quote, position: { x: rect.left, y: rect.bottom } });
        onEditingChange(true);
      }}
    >
      <MessageSquare />
    </Button>
  );
}

function DocumentCommentEditor({
  canvasId,
  quote,
  position,
  onDismiss,
}: {
  canvasId: string;
  quote: Omit<QuotedComment, 'comment'>;
  position: { x: number; y: number };
  onDismiss: () => void;
}) {
  const { t } = useTranslation();
  const target = useCommentDestination(canvasId);
  const staged = useRef(false);
  const [newChoice, setNewChoice] = useState<AgentChoice | null>(null);
  const profiles = useAcpProfiles();
  const nodes = useCanvasStore((state) => state.nodes);
  const [error, setError] = useState(false);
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

  function resolveSubmissionDestination(): {
    session: ChatSession;
    mode: AgentMode;
    destinationTarget: QuotedCommentDestinationTarget;
  } | null {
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

  function stage(comment: string) {
    if (!comment.trim() || staged.current) return;
    const resolved = resolveSubmissionDestination();
    if (!resolved) return;
    const { session, destinationTarget } = resolved;
    useChatStore
      .getState()
      .addQuotedComment(session.threadId, { ...quote, comment });
    target.rememberStaged(session.threadId);
    staged.current = true;
    onDismiss();
    revealQuotedCommentDraft(destinationTarget);
  }

  function send(comment: string) {
    if (!comment.trim() || staged.current) return;
    const resolved = resolveSubmissionDestination();
    if (!resolved) return;
    const { session, mode, destinationTarget } = resolved;
    target.rememberStaged(session.threadId);
    staged.current = true;
    onDismiss();
    void sendQuotedCommentDirect({
      session,
      mode,
      quotedComment: { ...quote, comment },
      destination: destinationTarget,
    });
  }

  return (
    <FragmentCommentPopover
      selection={{
        text: quote.quote,
        contextBefore: quote.contextBefore,
        contextAfter: quote.contextAfter,
        position,
      }}
      onDismiss={onDismiss}
      onAdd={stage}
      onSend={send}
      addDisabled={
        target.loading || unavailable || (!target.destination && !newChoice)
      }
    >
      {quote.source?.kind === 'file-reference' ? (
        <p className="text-fg-muted text-xs break-all">
          {t('messages.commentCapturedFile')} · {quote.source.path}
        </p>
      ) : null}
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
        builtInModes={['operate', 'ask']}
        menuLabel={t('messages.commentDestination')}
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
