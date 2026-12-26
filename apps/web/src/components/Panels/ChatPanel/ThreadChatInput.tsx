// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { ChevronDown, ChevronUp, CornerDownRight, X } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';

import { agentInboxApi } from '@/api/agentInbox';
import { Button } from '@/components/Common/Button';
import { toast } from '@/components/Common/Toast';
import { UserMessage } from '@/components/Messages/UserMessage';
import {
  createAgentTurnUserMessage,
  resumeAgentTurnQueue,
  steerAgentTurn,
} from '@/hooks/agentTurnController';
import { hasServerInbox, refreshServerInbox } from '@/hooks/serverInbox';
import { useChatSession } from '@/hooks/useChatSession';
import {
  selectThreadDraft,
  selectThreadIsStopping,
  selectThreadQueuedTurns,
  selectThreadTurnPhase,
  useChatStore,
} from '@/store/chatStore';

import { ChatInput, type ChatInputProps } from './ChatInput';

import type { AgentMode } from '@huabu/shared';

interface ThreadChatInputProps extends Omit<
  ChatInputProps,
  'value' | 'onChange' | 'onSubmit'
> {
  children?: ReactNode;
  onSubmit: (
    event: React.FormEvent,
    mode: AgentMode,
    draft: string,
    steer?: boolean,
  ) => void;
  /** The thread is not ready to send yet; submissions join the queue. */
  deferSubmission?: boolean;
}

export function ThreadChatInput({
  children,
  onSubmit,
  deferSubmission = false,
  ...props
}: ThreadChatInputProps) {
  const session = useChatSession();
  const { threadId } = session;
  const { t } = useTranslation();
  const [inboxError, setInboxError] = useState<string>();
  useEffect(() => {
    if (!hasServerInbox(session)) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        await refreshServerInbox(session);
        if (active) setInboxError(undefined);
      } catch (error) {
        if (active)
          setInboxError(error instanceof Error ? error.message : String(error));
      } finally {
        if (active)
          timer = setTimeout(() => {
            void refresh();
          }, 1000);
      }
    };
    void refresh();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [session]);
  const busy = useChatStore(
    (state) => selectThreadTurnPhase(state, threadId) !== 'idle',
  );
  const stopping = useChatStore((state) =>
    selectThreadIsStopping(state, threadId),
  );
  const queuedTurns = useChatStore((state) =>
    selectThreadQueuedTurns(state, threadId),
  );
  const [expandedIds, setExpandedIds] = useState<string[]>([]);
  // A turn being sent is already in the conversation once it is prepared, and
  // stays in the queue until the server accepts it. It is listed in one place.
  // One sent back to pending keeps its row, and with it Resume and Remove.
  const shownAbove = useChatStore((state) =>
    (state.threadsById[threadId]?.messages ?? [])
      .flatMap((message) =>
        message.role === 'user'
          ? [message.queuedTurnId, message.inboxMessageId].filter(Boolean)
          : [],
      )
      .join('\n'),
  );
  const queuedMessages = useMemo(() => {
    const above = new Set(shownAbove.split('\n'));
    return queuedTurns
      .filter((turn) => turn.status === 'pending' || !above.has(turn.id))
      .map((turn) => ({
        ...turn,
        expanded: expandedIds.includes(turn.id),
        message: above.has(turn.id)
          ? undefined
          : createAgentTurnUserMessage(turn.prepared),
      }));
  }, [queuedTurns, shownAbove, expandedIds]);
  const previews = queuedMessages.filter((turn) => turn.message);
  const allExpanded = previews.every((turn) => turn.expanded);
  const paused = useChatStore(
    (state) => state.threadsById[threadId]?.queuePaused ?? false,
  );
  const removeQueuedTurn = useChatStore((state) => state.removeQueuedTurn);
  const promoteQueuedTurnToSteer = useChatStore(
    (state) => state.promoteQueuedTurnToSteer,
  );
  const draft = useChatStore((state) => selectThreadDraft(state, threadId));
  const setDraft = useChatStore((state) => state.setDraft);
  const handleChange = useCallback(
    (text: string) => setDraft(threadId, text),
    [setDraft, threadId],
  );
  const handleSubmit = useCallback(
    (event: React.FormEvent, mode: AgentMode, steer?: boolean) => {
      onSubmit(event, mode, draft, steer);
    },
    [draft, onSubmit],
  );

  return (
    <>
      {inboxError ? (
        <div className="text-danger mb-2 text-xs" role="status">
          {inboxError}
        </div>
      ) : null}
      {queuedMessages.length > 0 ? (
        <section
          className="mb-2 min-w-0 text-xs"
          aria-label={t('chat.queuedMessages')}
        >
          <div className="flex items-center justify-between gap-2">
            {paused ? (
              <div className="mb-1 flex items-center justify-between gap-2">
                <span className="text-fg-muted" role="status">
                  {t('chat.queuePaused', { count: queuedMessages.length })}
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  // Resuming while a turn runs only lifts the pause: the queue
                  // sends once that turn has ended.
                  disabled={
                    stopping ||
                    props.disabled ||
                    props.submitDisabled ||
                    queuedTurns[0].status !== 'pending'
                  }
                  onClick={() => resumeAgentTurnQueue(session)}
                >
                  {t('chat.resumeQueue')}
                </Button>
              </div>
            ) : null}
            {/* One heading for the whole list, not one status per message. */}
            {!paused &&
            !stopping &&
            queuedMessages.some(
              (turn) => turn.status === 'pending' && !turn.steer,
            ) ? (
              <div className="text-fg-muted flex items-center" role="status">
                {t('chat.queuePending')}
              </div>
            ) : null}
            {previews.length > 1 ? (
              <Button
                variant="ghost"
                size="sm"
                className="ml-auto"
                aria-expanded={allExpanded}
                onClick={() =>
                  setExpandedIds(
                    allExpanded ? [] : previews.map((turn) => turn.id),
                  )
                }
              >
                {t(allExpanded ? 'chat.collapseQueue' : 'chat.expandQueue')}
              </Button>
            ) : null}
          </div>
          <ol className="-mx-2 max-h-[min(30dvh,15rem)] space-y-1 overflow-y-auto overscroll-contain px-2">
            {queuedMessages.map((turn) => (
              <li key={turn.id} className="min-w-0">
                {/* A steer being delivered reads as sending at once; it
                    stays here until the agent confirms, and goes back to an
                    ordinary queued row if it is not taken. */}
                {turn.status !== 'pending' || turn.steer ? (
                  <div
                    className="text-fg-muted mb-1 flex min-h-6 items-center"
                    role="status"
                  >
                    {t('chat.queueSending')}
                  </div>
                ) : null}
                <div className="group/queued-message relative min-w-0">
                  {turn.message ? (
                    <>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="w-full min-w-0 justify-start px-0 pr-16 text-left"
                        aria-expanded={turn.expanded}
                        onClick={() =>
                          setExpandedIds((ids) =>
                            ids.includes(turn.id)
                              ? ids.filter((id) => id !== turn.id)
                              : [...ids, turn.id],
                          )
                        }
                      >
                        {turn.expanded ? (
                          <ChevronUp aria-hidden />
                        ) : (
                          <ChevronDown aria-hidden />
                        )}
                        <span className="truncate">
                          {turn.expanded
                            ? t('chat.collapseQueuedMessage')
                            : turn.message.content.trim() ||
                              turn.message.quotedComments?.[0]?.comment ||
                              turn.message.attachments?.[0]?.label ||
                              turn.message.invokedSkills?.[0] ||
                              t('chat.queuePending')}
                        </span>
                      </Button>
                      {turn.expanded ? (
                        <UserMessage {...turn.message} isFirst />
                      ) : null}
                    </>
                  ) : (
                    <div className="text-fg-muted flex min-h-7 items-center pr-16">
                      {t('chat.queuedInChat')}
                    </div>
                  )}
                  {turn.inboxError ? (
                    <div className="text-danger text-xs" role="status">
                      {turn.inboxError}
                    </div>
                  ) : null}
                  {/* A steer being delivered has nothing to offer: it cannot
                      be sent again, and taking it back is no longer possible. */}
                  {!turn.steer ? (
                    <div className="pointer-events-none absolute top-0 right-0 z-10 opacity-0 transition-opacity group-focus-within/queued-message:pointer-events-auto group-focus-within/queued-message:opacity-100 group-hover/queued-message:pointer-events-auto group-hover/queued-message:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100">
                      {/* One capsule: send it now, or take it out of the queue. */}
                      <div className="bg-surface ring-fg-default/10 flex items-center gap-1 rounded-lg px-1.5 py-px ring-1">
                        {turn.status === 'pending' &&
                        !turn.inboxError &&
                        props.isStreaming &&
                        !stopping ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            iconOnly
                            className="text-fg-muted enabled:hover:bg-hover focus-visible:ring-info size-5 min-h-0 min-w-0 rounded-md p-0 focus-visible:ring-1 [&_svg]:size-3"
                            title={t('chat.steerQueuedTurn')}
                            aria-label={t('chat.steerQueuedLabel')}
                            onClick={() => {
                              promoteQueuedTurnToSteer(threadId, turn.id);
                              void steerAgentTurn(session, turn.id);
                              props.onCommit?.();
                            }}
                          >
                            <CornerDownRight aria-hidden="true" />
                          </Button>
                        ) : null}
                        <Button
                          variant="ghost"
                          size="sm"
                          iconOnly
                          className="text-fg-muted enabled:hover:bg-hover focus-visible:ring-info size-5 min-h-0 min-w-0 rounded-md p-0 focus-visible:ring-1 [&_svg]:size-3"
                          title={t('chat.removeFromQueue')}
                          disabled={turn.status !== 'pending'}
                          onClick={() => {
                            if (turn.serverOwned) {
                              void agentInboxApi
                                .remove(
                                  session.ownerCanvasId,
                                  threadId,
                                  turn.id,
                                )
                                .then(() => refreshServerInbox(session))
                                .catch((error: unknown) =>
                                  toast(
                                    error instanceof Error
                                      ? error.message
                                      : String(error),
                                    { tone: 'danger' },
                                  ),
                                );
                            } else removeQueuedTurn(threadId, turn.id);
                            props.onCommit?.();
                          }}
                        >
                          <X aria-hidden="true" />
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </div>
              </li>
            ))}
          </ol>
        </section>
      ) : null}
      {children}
      <ChatInput
        {...props}
        // A Stop the server has not confirmed yet already reads as stopped
        // here; a send still queues behind the turn until it settles.
        isStreaming={
          !stopping &&
          (props.isStreaming ||
            busy ||
            queuedTurns.some((turn) => turn.status !== 'pending'))
        }
        queueSubmission={
          props.isStreaming || busy || deferSubmission || queuedTurns.length > 0
        }
        value={draft}
        onChange={handleChange}
        onSubmit={handleSubmit}
      />
    </>
  );
}
