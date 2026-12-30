// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { TextArea } from '@/components/Common/TextArea';
import { toast } from '@/components/Common/Toast';
import { UserMessage } from '@/components/Messages/UserMessage';
import { editInboxTurn } from '@/hooks/serverInbox';
import { useAutoSizeTextArea } from '@/hooks/useAutoSizeTextArea';
import { patchThread, useChatStore } from '@/store/chatStore';

import { QuotedCommentDraft } from './QuotedCommentDraft';

import type { visibleQueue } from '@/store/chatDelivery';

export function QueuedMessageEditor({
  message,
  onSavingChange,
  onClose,
}: {
  message: ReturnType<typeof visibleQueue>[number];
  onSavingChange: (busy: boolean) => void;
  onClose: (restoreFocus?: boolean) => void;
}) {
  const { t } = useTranslation();
  const { id, prepared, serverOwned } = message.attempt;
  const { session } = prepared;
  const { threadId } = session;
  const input = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState(() => ({
    content: message.content,
    comments: (message.quotedComments ?? []).map((quote, key) => ({
      key,
      quote,
    })),
  }));
  const saved = useRef(draft);
  const pending = useRef<typeof draft | undefined>(undefined);
  const writing = useRef(false);
  const [error, setError] = useState('');
  useAutoSizeTextArea(input, draft.content);
  useLayoutEffect(() => {
    input.current?.focus();
  }, []);

  // Coalesce changes behind one request. Comment indices refer to the last
  // acknowledged version, not the original positions before removals.
  async function flush() {
    if (writing.current) return;
    writing.current = true;
    onSavingChange(true);
    try {
      while (pending.current) {
        const next = pending.current;
        pending.current = undefined;
        const base = saved.current;
        await editInboxTurn(session, id, {
          expectedContent: base.content,
          expectedComments: base.comments.map(({ quote }) => quote.comment),
          content: next.content,
          comments: next.comments.map(({ key, quote }) => ({
            index: base.comments.findIndex((item) => item.key === key),
            comment: quote.comment,
          })),
        });
        saved.current = next;
      }
    } catch (reason) {
      pending.current = undefined;
      const detail = reason instanceof Error ? reason.message : String(reason);
      setError(detail);
      toast(detail, { tone: 'danger' });
    } finally {
      writing.current = false;
      onSavingChange(false);
    }
  }
  function change(next: typeof draft) {
    setDraft(next);
    if (
      next.comments.some(({ quote }) => !quote.comment.trim()) ||
      (!next.content.trim() &&
        !next.comments.length &&
        !(
          serverOwned &&
          (prepared.attachments?.length || prepared.invokedSkills?.length)
        ))
    ) {
      setError(t('chat.queueEditEmpty'));
      return;
    }
    setError('');
    if (serverOwned) {
      pending.current = next;
      void flush();
      return;
    }
    useChatStore.setState((state) => {
      const thread = state.threadsById[threadId];
      if (!thread) return state;
      return patchThread(state, threadId, {
        queuedTurns: thread.queuedTurns.map((turn) =>
          turn.id === id &&
          !turn.serverOwned &&
          turn.status === 'pending' &&
          !turn.steer
            ? {
                ...turn,
                prepared: {
                  ...turn.prepared,
                  content: next.content,
                  quotedComments: next.comments.map(({ quote }) => quote),
                },
              }
            : turn,
        ),
      });
    });
  }
  return (
    <div
      className="p-3"
      onBlur={(event) => {
        const root = event.currentTarget;
        if (root.contains(event.relatedTarget)) return;
        queueMicrotask(() => {
          if (root.isConnected && !root.contains(document.activeElement))
            onClose();
        });
      }}
    >
      <UserMessage
        {...message}
        isFirst
        layout="queue"
        queueEditor={
          <div className="flex min-w-0 flex-col gap-2">
            {draft.comments.map(({ key, quote }) => (
              <QuotedCommentDraft
                key={key}
                comment={quote}
                disabled={false}
                keepOnEscape
                onChange={(comment) =>
                  change({
                    ...draft,
                    comments: draft.comments.map((item) =>
                      item.key === key
                        ? { key, quote: { ...quote, comment } }
                        : item,
                    ),
                  })
                }
                onRemove={() => {
                  change({
                    ...draft,
                    comments: draft.comments.filter((item) => item.key !== key),
                  });
                  input.current?.focus();
                }}
                onKeyboardEditEnd={() => input.current?.focus()}
              />
            ))}
            {message.invokedSkills?.length ? (
              <span className="text-fg-muted font-mono">
                {message.invokedSkills.map((skill) => `/${skill}`).join(' ')}
              </span>
            ) : null}
            <TextArea
              ref={input}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  event.stopPropagation();
                  onClose(true);
                }
              }}
              aria-label={t('chat.editQueued')}
              placeholder={t('chat.inputPlaceholder')}
              value={draft.content}
              rows={1}
              className="max-h-[8lh] w-full resize-none overflow-y-auto overscroll-contain rounded-none border-0 bg-transparent p-0 text-sm focus:ring-0 max-md:text-base"
              onChange={(event) =>
                change({ ...draft, content: event.target.value })
              }
            />
            {error ? (
              <p role="alert" className="text-danger wrap-anywhere">
                {error}
              </p>
            ) : null}
          </div>
        }
      />
    </div>
  );
}
