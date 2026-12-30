// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { ChevronDown, CornerDownRight, X } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useId,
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
import { QueuedMessageEditor } from './QueuedMessageEditor';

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

function reportError(error: unknown) {
  toast(error instanceof Error ? error.message : String(error), {
    tone: 'danger',
  });
}

export function ThreadChatInput({
  children,
  onSubmit,
  deferSubmission = false,
  ...props
}: ThreadChatInputProps) {
  const session = useChatSession();
  const { threadId } = session;
  const [inboxError, setInboxError] = useState<string>();
  const visible = useChatStore(
    useShallow((state) =>
      visibleQueue(state.threadsById[threadId], session.ownerCanvasId),
    ),
  );
  const ambiguousId = visible.find(
    ({ attempt }) => attempt.serverOwned && attempt.steerAmbiguous,
  )?.attempt.id;
  const [checkedId, setCheckedId] = useState<string>();
  const checkInbox = useMemo(() => {
    let pending: ReturnType<typeof refreshServerInbox> | undefined;
    return (manual = false) => {
      pending ??= refreshServerInbox(session, manual).finally(() => {
        pending = undefined;
      });
      return pending;
    };
  }, [session]);
  useEffect(() => {
    if (!hasServerInbox(session)) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        await checkInbox();
        if (active) setInboxError(undefined);
      } catch (error) {
        if (active)
          setInboxError(error instanceof Error ? error.message : String(error));
      } finally {
        if (active) setCheckedId(ambiguousId);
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
  }, [session, ambiguousId, checkInbox]);
  const busy = useChatStore(
    (state) => selectThreadTurnPhase(state, threadId) !== 'idle',
  );
  const stopping = useChatStore((state) =>
    selectThreadIsStopping(state, threadId),
  );
  const queuedTurns = useChatStore((state) =>
    selectThreadQueuedTurns(state, threadId),
  );
  const paused = useChatStore((state) =>
    selectThreadQueuePaused(state, threadId),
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
      {visible.length ? (
        <MessageQueue
          key={`${session.ownerCanvasId}:${threadId}`}
          visible={visible}
          checkInbox={checkInbox}
          autoChecking={ambiguousId !== checkedId ? ambiguousId : undefined}
          controls={{
            paused,
            stopping,
            disabled: !!(props.disabled || props.submitDisabled),
            streaming: !!props.isStreaming,
          }}
          onCommit={props.onCommit}
        />
      ) : null}
      {children}
      <ChatInput
        {...props}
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

function MessageQueue({
  visible,
  checkInbox,
  autoChecking,
  controls,
  onCommit,
}: {
  visible: ReturnType<typeof visibleQueue>;
  checkInbox: (manual: boolean) => ReturnType<typeof refreshServerInbox>;
  autoChecking?: string;
  controls: Parameters<typeof queueActions>[1] & { paused: boolean };
  onCommit: ChatInputProps['onCommit'];
}) {
  const { t } = useTranslation();
  const session = useChatSession();
  const { threadId, ownerCanvasId } = session;
  const turns = useChatStore((state) =>
    selectThreadQueuedTurns(state, threadId),
  );
  const queue = queuePresentation(turns, ownerCanvasId, controls);
  const [collapsed, setCollapsed] = useState(false);
  const [open, setOpen] = useState<string>();
  const [saving, setSaving] = useState<Set<string>>(() => new Set());
  const restoreFocus = useRef<string | undefined>(undefined);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport || !window.matchMedia('(pointer: coarse)').matches) return;
    const compact = () => {
      if (
        !open &&
        viewport.height < 540 &&
        document.activeElement?.matches('textarea[name="agent-message"]')
      )
        setCollapsed(true);
    };
    compact();
    viewport.addEventListener('resize', compact);
    return () => viewport.removeEventListener('resize', compact);
  }, [open]);
  const [checkingId, setCheckingId] = useState<string>();
  const listId = useId();
  const rows = visible.map((message) => ({
    message,
    turn: message.attempt,
    actions: queueActions(message.attempt, controls),
  }));
  const blocker = queue.blocker;
  const problem = blocker
    ? { turn: blocker, actions: queueActions(blocker, controls) }
    : queue.canResume && ownerCanvasId
      ? undefined
      : (rows.find(({ turn }) => turn.steerAmbiguous || turn.inboxError) ??
        rows.find(({ turn }) => turn.steer || turn.status === 'sending') ??
        rows.find(({ actions }) => actions.issue));
  const problemIndex = rows.findIndex(
    ({ turn }) => turn.id === problem?.turn.id,
  );
  const uncertain =
    problem?.actions.issue === 'uncertain' || problem?.turn.steerAmbiguous;
  const checking =
    !!problem &&
    uncertain &&
    (problem.turn.id === checkingId || problem.turn.id === autoChecking);
  const failed =
    !uncertain &&
    (problem?.actions.issue === 'failed' || problem?.turn.inboxError);
  const label = problem
    ? checking
      ? t('chat.queueChecking')
      : uncertain
        ? t('chat.queueUncertain')
        : failed
          ? t('chat.queueFailed')
          : t('chat.queueSending')
    : queue.paused
      ? t('chat.queuePaused')
      : t('chat.queuePending');
  const toggle = () => {
    setOpen(undefined);
    setCollapsed(!collapsed);
  };
  return (
    <section
      className="mb-2 min-w-0 text-xs"
      aria-label={t('chat.queuedMessages')}
    >
      <div className="text-fg-muted flex min-h-9 items-center justify-between gap-2">
        <Button
          variant="ghost"
          size="sm"
          className="min-w-0 gap-2 px-2 text-xs"
          aria-expanded={!collapsed}
          aria-controls={listId}
          aria-label={t(collapsed ? 'chat.expandQueue' : 'chat.collapseQueue')}
          onClick={toggle}
        >
          <ChevronDown aria-hidden className={cn(collapsed && '-rotate-90')} />
          <span
            role="status"
            className={cn(
              'truncate',
              !checking &&
                (uncertain ? 'text-warning' : failed && 'text-danger'),
            )}
          >
            {failed && queue.paused ? `${t('chat.queuePaused')} · ` : null}
            {problemIndex >= 0 && !(failed && problemIndex === 0)
              ? t('chat.queueItemStatus', {
                  index: problemIndex + 1,
                  status: label,
                })
              : label}
            {collapsed && !problem ? ` · ${visible.length}` : null}
          </span>
        </Button>
        {uncertain && ownerCanvasId && !checking ? (
          <Button
            variant="ghost"
            size="sm"
            className="shrink-0 text-xs"
            disabled={controls.stopping}
            onClick={() => {
              setCheckingId(problem.turn.id);
              void checkInbox(true)
                .catch(reportError)
                .finally(() => setCheckingId(undefined));
            }}
          >
            {t('chat.queueCheck')}
          </Button>
        ) : problem?.actions.retry ? (
          <Button
            variant="ghost"
            size="sm"
            className="shrink-0 text-xs"
            onClick={() => {
              void retryAgentTurn(session, { queuedId: problem.turn.id }).catch(
                reportError,
              );
            }}
          >
            {t('chat.queueRetry')}
          </Button>
        ) : queue.paused && !queue.blocked && !uncertain ? (
          <Button
            variant="ghost"
            size="sm"
            className="shrink-0 text-xs"
            disabled={!queue.canResume}
            onClick={() => resumeAgentTurnQueue(session)}
          >
            {t('chat.resumeQueue')}
          </Button>
        ) : null}
      </div>
      <ol
        id={listId}
        hidden={collapsed}
        className={cn(
          '-mx-1 space-y-2 overflow-y-auto overscroll-contain px-1 py-1',
          open ? 'max-h-[min(44dvh,22rem)]' : 'max-h-[min(30dvh,15rem)]',
        )}
      >
        {rows.map(({ message, turn, actions }, index) => {
          const expanded = open === message.id;
          const editable =
            turn.status === 'pending' &&
            !turn.steer &&
            !turn.steerAmbiguous &&
            !turn.inboxError &&
            !actions.issue &&
            !controls.disabled &&
            !controls.stopping &&
            turn.prepared.inputKind === 'text' &&
            (turn.serverOwned ? turn.editable : !ownerCanvasId);
          const summary =
            message.content.trim() ||
            message.quotedComments?.[0]?.comment ||
            message.attachments?.[0]?.label ||
            message.invokedSkills?.[0] ||
            message.selectedNodeIds?.[0] ||
            t('chat.queuedMessages');
          const waiting = message.placement === 'awaitingSteer';
          const savingEdit = saving.has(turn.id);
          return (
            <li
              key={message.id}
              className={cn(
                'group/queued-message bg-surface border-edge-default relative min-w-0 rounded-xl border',
                expanded &&
                  editable &&
                  'focus-within:border-info focus-within:ring-info-bg focus-within:ring-2',
              )}
            >
              {expanded && editable ? (
                <QueuedMessageEditor
                  message={message}
                  onSavingChange={(busy) => {
                    setSaving((current) => {
                      const next = new Set(current);
                      if (busy) next.add(turn.id);
                      else next.delete(turn.id);
                      return next;
                    });
                  }}
                  onClose={(restore) => {
                    if (restore) restoreFocus.current = message.id;
                    setOpen((current) =>
                      current === message.id ? undefined : current,
                    );
                  }}
                />
              ) : (
                <>
                  {waiting ? (
                    <div className="flex h-10 items-center gap-2 pr-20 pl-3 [@media(hover:none)]:h-11">
                      <span className="text-fg-muted w-4">{index + 1}</span>
                      <span className="truncate">{summary}</span>
                    </div>
                  ) : (
                    <Button
                      ref={(button) => {
                        if (button && restoreFocus.current === message.id) {
                          restoreFocus.current = undefined;
                          button.focus({ preventScroll: true });
                        }
                      }}
                      variant="ghost"
                      size="sm"
                      className="text-fg-default h-10 w-full min-w-0 justify-start gap-2 rounded-xl pr-20 pl-3 text-left text-xs font-normal enabled:hover:bg-transparent [@media(hover:none)]:h-11 [@media(hover:none)]:pr-22"
                      aria-expanded={expanded}
                      aria-busy={savingEdit}
                      aria-disabled={savingEdit}
                      aria-label={`${t(
                        editable
                          ? 'chat.editQueued'
                          : expanded
                            ? 'chat.collapseQueuedMessage'
                            : 'chat.expandQueuedMessage',
                      )}: ${index + 1} · ${summary}`}
                      onClick={() => {
                        if (!savingEdit)
                          setOpen(expanded ? undefined : message.id);
                      }}
                    >
                      <span className="text-fg-muted w-4 shrink-0 tabular-nums">
                        {index + 1}
                      </span>
                      <span
                        data-queue-preview={message.id}
                        className="truncate"
                      >
                        {summary}
                      </span>
                    </Button>
                  )}
                  {expanded ? (
                    <div className="pb-2">
                      <UserMessage {...message} isFirst layout="queue" />
                      {turn.inboxError ? (
                        <p className="text-danger px-3 pt-1 wrap-anywhere">
                          {turn.inboxError}
                        </p>
                      ) : null}
                    </div>
                  ) : null}
                  {!waiting && !turn.steer ? (
                    <div className="text-fg-muted pointer-events-none absolute top-0 right-1 flex h-10 items-center gap-1 opacity-0 group-focus-within/queued-message:pointer-events-auto group-focus-within/queued-message:opacity-100 group-hover/queued-message:pointer-events-auto group-hover/queued-message:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:h-11 [@media(hover:none)]:opacity-100">
                      {actions.steer && !queue.blocked && !queue.paused ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          iconOnly
                          className="size-8 [@media(hover:none)]:size-9"
                          title={t('chat.steerQueuedTurn')}
                          aria-label={t('chat.steerQueuedLabel')}
                          onClick={() => {
                            useChatStore
                              .getState()
                              .promoteQueuedTurnToSteer(threadId, turn.id);
                            void steerAgentTurn(session, turn.id);
                            onCommit?.();
                          }}
                        >
                          <CornerDownRight aria-hidden />
                        </Button>
                      ) : null}
                      <Button
                        variant="ghost"
                        size="sm"
                        iconOnly
                        className="size-8 [@media(hover:none)]:size-9"
                        title={t('chat.removeFromQueue')}
                        disabled={!actions.remove}
                        onClick={() => {
                          if (turn.serverOwned)
                            void removeInboxTurn(session, turn.id).catch(
                              reportError,
                            );
                          else
                            useChatStore
                              .getState()
                              .removeQueuedTurn(threadId, turn.id);
                          onCommit?.();
                        }}
                      >
                        <X aria-hidden />
                      </Button>
                    </div>
                  ) : null}
                </>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
