// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { ChevronDown, ChevronUp, CornerDownRight, X } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';

import { Button } from '@/components/Common/Button';
import { cn } from '@/components/Common/cn';
import { toast } from '@/components/Common/Toast';
import { StatusMessage } from '@/components/Messages/StatusMessage';
import { UserMessage } from '@/components/Messages/UserMessage';
import {
  resumeAgentTurnQueue,
  steerAgentTurn,
} from '@/hooks/agentTurnController';
import { retryAgentTurn } from '@/hooks/agentTurnQueue';
import {
  hasServerInbox,
  refreshServerInbox,
  removeInboxTurn,
} from '@/hooks/serverInbox';
import { useChatSession } from '@/hooks/useChatSession';
import {
  queueActions,
  queuePresentation,
  visibleQueue,
} from '@/store/chatDelivery';
import {
  selectThreadDraft,
  selectThreadIsStopping,
  selectThreadQueuePaused,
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
  const queueRef = useRef<HTMLOListElement>(null);
  const [overflowIds, setOverflowIds] = useState<string[]>([]);
  const visible = useChatStore(
    useShallow((state) =>
      visibleQueue(state.threadsById[threadId], session.ownerCanvasId),
    ),
  );
  const disabled = !!(props.disabled || props.submitDisabled);
  useLayoutEffect(() => {
    const previews = queueRef.current?.querySelectorAll<HTMLElement>(
      '[data-queue-preview]',
    );
    if (!previews?.length) return;
    const measure = () => {
      const ids = Array.from(previews).flatMap((preview) =>
        preview.scrollHeight > preview.clientHeight &&
        preview.dataset.queuePreview
          ? [preview.dataset.queuePreview]
          : [],
      );
      setOverflowIds((previous) =>
        previous.length === ids.length &&
        previous.every((id, i) => id === ids[i])
          ? previous
          : ids,
      );
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    previews.forEach((preview) => observer.observe(preview));
    return () => observer.disconnect();
  }, [visible]);
  const queuedMessages = useMemo(() => {
    return visible.map((message) => {
      const expandable =
        message.placement === 'queue' &&
        Boolean(
          overflowIds.includes(message.id) ||
          message.quotedComments?.length ||
          message.attachments?.length ||
          message.selectedNodeIds?.length ||
          message.invokedSkills?.length ||
          message.inkInterpretation,
        );
      return {
        ...message.attempt,
        expandable,
        expanded: expandable && expandedIds.includes(message.id),
        actions: queueActions(message.attempt, {
          streaming: !!props.isStreaming,
          stopping,
          disabled,
        }),
        message,
      };
    });
  }, [
    visible,
    props.isStreaming,
    stopping,
    disabled,
    expandedIds,
    overflowIds,
  ]);
  const previews = queuedMessages.filter((turn) => turn.expandable);
  const allExpanded = previews.every((turn) => turn.expanded);
  const paused = useChatStore((state) =>
    selectThreadQueuePaused(state, threadId),
  );
  const queue = queuePresentation(queuedTurns, visible, session.ownerCanvasId, {
    paused,
    stopping,
    disabled,
  });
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
            {queue.blocked ? (
              <div className="text-fg-muted mb-1" role="status">
                {queue.blocked === 'uncertain'
                  ? t('chat.queueBlockedUncertain')
                  : t('chat.queueBlockedFailed')}
              </div>
            ) : queue.paused ? (
              <div className="mb-1 flex items-center justify-between gap-2">
                <span className="text-fg-muted" role="status">
                  {t('chat.queuePaused', { count: queuedMessages.length })}
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={!queue.canResume}
                  onClick={() => resumeAgentTurnQueue(session)}
                >
                  {t('chat.resumeQueue')}
                </Button>
              </div>
            ) : null}
            {/* One heading for the whole list, not one status per message. */}
            {queue.pending ? (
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
                    allExpanded ? [] : previews.map((turn) => turn.message.id),
                  )
                }
              >
                {t(allExpanded ? 'chat.collapseQueue' : 'chat.expandQueue')}
              </Button>
            ) : null}
          </div>
          <ol
            ref={queueRef}
            className="-mx-2 max-h-[min(30dvh,15rem)] space-y-1 overflow-y-auto overscroll-contain px-2"
          >
            {queuedMessages.map((turn) => (
              <li key={turn.message.id} className="min-w-0">
                {/* A steer being delivered reads as sending at once; it
                    stays here until the agent confirms, and goes back to an
                    ordinary queued row if it is not taken. */}
                {turn.steer || turn.steerAmbiguous ? (
                  <div
                    className="text-fg-muted mb-1 flex min-h-6 items-center"
                    role="status"
                  >
                    {turn.steerAmbiguous &&
                    turn.message.placement === 'awaitingSteer'
                      ? t('chat.queueUncertain')
                      : turn.steerAmbiguous
                        ? t('chat.waitingForAI')
                        : t('chat.queueSending')}
                  </div>
                ) : null}
                <div className="group/queued-message relative min-w-0">
                  {turn.message.placement === 'queue' ? (
                    <>
                      {turn.expandable ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          iconOnly
                          className="absolute top-0 left-0 z-10"
                          aria-label={t(
                            turn.expanded
                              ? 'chat.collapseQueuedMessage'
                              : 'chat.expandQueuedMessage',
                          )}
                          aria-expanded={turn.expanded}
                          onClick={() =>
                            setExpandedIds((ids) =>
                              ids.includes(turn.message.id)
                                ? ids.filter((id) => id !== turn.message.id)
                                : [...ids, turn.message.id],
                            )
                          }
                        >
                          {turn.expanded ? (
                            <ChevronUp aria-hidden />
                          ) : (
                            <ChevronDown aria-hidden />
                          )}
                        </Button>
                      ) : null}
                      {/* Keep the collapsed width measurable while expanded. */}
                      <div
                        className={cn(
                          'py-1 pr-16 pl-6',
                          turn.expanded && 'invisible absolute inset-x-0 top-0',
                        )}
                      >
                        <div
                          data-queue-preview={turn.message.id}
                          className="line-clamp-2 wrap-anywhere whitespace-pre-wrap"
                        >
                          {turn.message.content.trim() ||
                            turn.message.quotedComments?.[0]?.comment ||
                            turn.message.attachments?.[0]?.label ||
                            turn.message.invokedSkills?.[0] ||
                            t('chat.queuePending')}
                        </div>
                      </div>
                      {turn.expanded ? (
                        <UserMessage {...turn.message} isFirst layout="queue" />
                      ) : null}
                    </>
                  ) : (
                    <UserMessage {...turn.message} isFirst />
                  )}
                  {turn.inboxError || turn.actions.issue ? (
                    <StatusMessage
                      status="error"
                      detail={
                        !turn.inboxError
                          ? turn.actions.issue === 'uncertain'
                            ? t('chat.queueUncertain')
                            : t('chat.queueFailed')
                          : !turn.actions.retryable
                            ? turn.inboxError
                            : t('chat.sendRejected', {
                                reason: turn.inboxError,
                              })
                      }
                      onRetry={
                        !turn.actions.retry
                          ? undefined
                          : () => {
                              void retryAgentTurn(session, {
                                queuedId: turn.id,
                              }).catch((error: unknown) =>
                                toast(
                                  error instanceof Error
                                    ? error.message
                                    : String(error),
                                  { tone: 'danger' },
                                ),
                              );
                            }
                      }
                    />
                  ) : null}
                  {/* A steer being delivered has nothing to offer: it cannot
                      be sent again, and taking it back is no longer possible. */}
                  {!turn.steer && turn.message.placement === 'queue' ? (
                    <div className="pointer-events-none absolute top-0 right-0 z-10 opacity-0 transition-opacity group-focus-within/queued-message:pointer-events-auto group-focus-within/queued-message:opacity-100 group-hover/queued-message:pointer-events-auto group-hover/queued-message:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100">
                      {/* One capsule: send it now, or take it out of the queue. */}
                      <div className="bg-surface ring-fg-default/10 flex items-center gap-1 rounded-lg px-1.5 py-px ring-1">
                        {turn.actions.steer ? (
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
                          disabled={!turn.actions.remove}
                          onClick={() => {
                            if (turn.serverOwned) {
                              void removeInboxTurn(session, turn.id).catch(
                                (error: unknown) =>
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
