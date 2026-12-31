// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { X } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/Common/Button';
import { TextArea } from '@/components/Common/TextArea';
import { QuotedCommentCard } from '@/components/Messages/QuotedCommentCard';
import { useAnnotationHighlight } from '@/components/Panels/Canvas/annotate/annotationMarkStore';
import { useAutoSizeTextArea } from '@/hooks/useAutoSizeTextArea';

import type { QuotedComment } from '@huabu/shared';

export function QuotedCommentDraft({
  comment,
  markKey,
  disabled,
  onChange,
  onRemove,
  onKeyboardEditEnd,
  onKeyboardSend,
}: {
  comment: QuotedComment;
  /** Identifies this draft's mark on the Canvas, to highlight it on hover. */
  markKey?: string;
  disabled: boolean;
  onChange: (value: string) => void;
  onRemove: () => void;
  onKeyboardEditEnd: () => void;
  /** Ctrl/Cmd+Enter: finish the edit and send the whole draft. */
  onKeyboardSend: (event: React.KeyboardEvent) => void;
}) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  const original = useRef(comment.comment);
  const settled = useRef(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const errorId = useId();
  const invalid = !comment.comment.trim();
  useAutoSizeTextArea(inputRef, comment.comment, editing);
  const setHighlight = useAnnotationHighlight((state) => state.set);
  useEffect(
    () => () => {
      if (markKey && useAnnotationHighlight.getState().key === markKey) {
        setHighlight(null);
      }
    },
    [markKey, setHighlight],
  );

  useEffect(() => {
    if (!editing) return;
    inputRef.current?.focus({ preventScroll: true });
    inputRef.current?.select();
  }, [editing]);

  const finishEditing = () => {
    if (settled.current || invalid) return;
    settled.current = true;
    const trimmed = comment.comment.trim();
    if (trimmed !== comment.comment) onChange(trimmed);
    setEditing(false);
  };

  return (
    // Pointing at a draft shows which place on the Canvas it is about.
    <div
      className="contents"
      onPointerEnter={() => markKey && setHighlight(markKey)}
      onPointerLeave={() => markKey && setHighlight(null)}
    >
      <QuotedCommentCard
        comment={comment}
        action={
          <Button
            size="sm"
            variant="ghost"
            shape="pill"
            iconOnly
            className="bg-hover focus-visible:ring-info enabled:hover:bg-edge-default focus-visible:ring-1"
            title={t('messages.removeQuotedComment')}
            disabled={disabled}
            onClick={onRemove}
          >
            <X aria-hidden="true" />
          </Button>
        }
      >
        {editing ? (
          <>
            <TextArea
              ref={inputRef}
              aria-label={t('messages.fragmentComment')}
              aria-invalid={invalid}
              aria-describedby={invalid ? errorId : undefined}
              autoComplete="off"
              name="quoted-comment"
              rows={1}
              size="md"
              // Edited where it stands: the same text metrics as the resting
              // comment, drawn as a live field (a raised surface with a hairline
              // border, as every in-place rename is) so it cannot be mistaken
              // for the resting comment.
              className="bg-surface border-edge-default focus:border-edge-default aria-invalid:focus:border-danger -ml-1 block w-[calc(100%+0.25rem)] resize-none overflow-hidden px-1 py-0.5 text-sm leading-5 focus:ring-0"
              placeholder={t('messages.fragmentCommentPlaceholder')}
              value={comment.comment}
              disabled={disabled}
              required
              onChange={(event) => onChange(event.target.value)}
              onBlur={finishEditing}
              onKeyDown={(event) => {
                event.stopPropagation();
                if (event.key === 'Enter') {
                  if (
                    event.nativeEvent.isComposing ||
                    event.nativeEvent.keyCode === 229
                  ) {
                    event.preventDefault();
                    return;
                  }
                  if (event.shiftKey) return;
                  event.preventDefault();
                  finishEditing();
                  if (!invalid) {
                    if ((event.metaKey || event.ctrlKey) && !event.altKey)
                      onKeyboardSend(event);
                    else onKeyboardEditEnd();
                  }
                } else if (
                  event.key === 'Escape' &&
                  !event.nativeEvent.isComposing
                ) {
                  event.preventDefault();
                  settled.current = true;
                  onChange(original.current);
                  setEditing(false);
                  onKeyboardEditEnd();
                }
              }}
            />
            {invalid ? (
              <p id={errorId} role="alert" className="text-danger text-xs">
                {t('messages.quotedCommentRequired')}
              </p>
            ) : null}
          </>
        ) : (
          <Button
            variant="ghost"
            size="sm"
            aria-label={t('messages.editQuotedComment')}
            disabled={disabled}
            // Reads as editable text: a text cursor and a hover surface, on
            // the same box the field takes when it is clicked.
            className="text-fg-default focus-visible:ring-info -ml-1 w-[calc(100%+0.25rem)] cursor-text justify-start rounded-md border border-transparent px-1 py-0.5 text-left text-sm leading-5 font-normal focus-visible:ring-1"
            onClick={() => {
              original.current = comment.comment;
              settled.current = false;
              setEditing(true);
            }}
          >
            <span className="min-w-0 flex-1 wrap-anywhere whitespace-pre-wrap">
              {comment.comment || t('messages.fragmentCommentPlaceholder')}
            </span>
          </Button>
        )}
      </QuotedCommentCard>
    </div>
  );
}
