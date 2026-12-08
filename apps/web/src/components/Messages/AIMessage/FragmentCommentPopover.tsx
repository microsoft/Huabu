// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { ArrowUp } from 'lucide-react';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/Common/Button';
import { Popover } from '@/components/Common/Popover';
import { scrollTooltipOnKey } from '@/components/Common/scrollTooltipOnKey';
import { TextArea } from '@/components/Common/TextArea';
import { Tooltip } from '@/components/Common/Tooltip';
import { useAutoSizeTextArea } from '@/hooks/useAutoSizeTextArea';
import { useCommentSelectionHighlight } from '@/hooks/useCommentSelectionHighlight';
import { formatShortcut } from '@/utils/platform';

import type { MilkdownPreviewSelection } from '@/components/Milkdown/MilkdownPreview';
import type { ReactNode } from 'react';

export type FragmentCommentSelection = Pick<
  MilkdownPreviewSelection,
  'text' | 'contextBefore' | 'contextAfter' | 'position' | 'selectionRect'
> & {
  /**
   * The page range the passage was selected as. It stays marked while the form
   * is open, which the page's own selection does not.
   */
  domRange?: Range;
  /** Where the passage lives, to look for it in when the page redraws it. */
  highlightRoot?: Element | null;
};

interface FragmentCommentPopoverProps {
  selection: FragmentCommentSelection;
  onAdd: (comment: string) => void;
  onSend?: (comment: string) => void;
  onDismiss: () => void;
  children?: ReactNode;
  addDisabled?: boolean;
}

export function FragmentCommentPopover({
  selection,
  onAdd,
  onSend,
  onDismiss,
  children,
  addDisabled = false,
}: FragmentCommentPopoverProps) {
  const { t } = useTranslation();
  const [comment, setComment] = useState('');
  const inputRef = useRef<HTMLTextAreaElement>(null);
  useAutoSizeTextArea(inputRef, comment, true);
  useCommentSelectionHighlight(selection.domRange, {
    root: selection.highlightRoot,
    quote: selection.text,
    contextBefore: selection.contextBefore,
    contextAfter: selection.contextAfter,
  });
  const addLabel = t('messages.addCommentToInput');
  const submitTitle = onSend
    ? t('messages.addCommentToInputShortcutHint', {
        shortcut: formatShortcut('Ctrl/Cmd+Enter'),
      })
    : addLabel;

  return (
    <Popover
      position={selection.position}
      offset={{ x: 4, y: 8 }}
      onDismiss={onDismiss}
      className="w-80 rounded-3xl p-2"
      onOpenAutoFocus={() => inputRef.current?.focus({ preventScroll: true })}
    >
      <form
        className="flex flex-col gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (comment.trim() && !addDisabled) onAdd(comment);
        }}
      >
        <figure className="min-w-0 px-[19px] pt-1">
          <figcaption className="sr-only">
            {t('messages.fragmentQuotedPassage')}
          </figcaption>
          {/* One line, so the input below stays the focus; focusing or
              hovering the line shows the full passage. */}
          <blockquote className="min-w-0">
            <Tooltip
              content={selection.text.trim()}
              interactive
              wrapperClassName="block w-full min-w-0"
              contentClassName="max-h-[min(60dvh,24rem)] max-w-[min(90vw,24rem)] overflow-y-auto overscroll-contain wrap-anywhere whitespace-pre-wrap"
            >
              <Button
                variant="ghost"
                size="sm"
                aria-label={`${t('messages.fragmentQuotedPassage')}: ${selection.text.trim()}`}
                onKeyDown={scrollTooltipOnKey}
                className="text-fg-subtle focus-visible:ring-info block w-full min-w-0 cursor-default truncate px-0 py-0 text-left text-xs font-normal focus-visible:ring-1 enabled:hover:bg-transparent"
              >
                {selection.text.trim()}
              </Button>
            </Tooltip>
          </blockquote>
        </figure>
        {/* The same box as the chat input: the destination and the send
            control sit in its footer row. Corners are concentric: the panel
            (24px radius) is 8px from the box (16px), and the box is 8px from
            the destination's hover surface (8px). The quotation lines up
            with the field's text: 1px border, 8px padding, 10px field inset. */}
        <div className="focus-within:border-info focus-within:ring-info-bg border-edge-default bg-surface rounded-2xl border p-2 transition-colors focus-within:ring-2">
          <TextArea
            ref={inputRef}
            rows={2}
            size="md"
            className="placeholder:text-fg-muted block max-h-[10lh] min-h-[2lh] w-full resize-none overflow-y-auto rounded-none border-0 bg-transparent px-2.5 py-1.5 focus:ring-0"
            aria-label={t('messages.fragmentComment')}
            placeholder={t('messages.fragmentCommentPlaceholder')}
            value={comment}
            onChange={(event) => setComment(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter') return;
              event.stopPropagation();
              if (
                event.nativeEvent.isComposing ||
                event.nativeEvent.keyCode === 229
              ) {
                event.preventDefault();
                return;
              }
              if (
                (event.ctrlKey || event.metaKey) &&
                !event.altKey &&
                !event.shiftKey
              ) {
                event.preventDefault();
                if (comment.trim() && !addDisabled) {
                  (onSend ?? onAdd)(comment);
                }
                return;
              }
              if (event.shiftKey) return;
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }}
          />
          <div className="mt-1 flex items-center justify-between gap-3">
            <div className="flex min-w-0 flex-1 flex-col [&_.ink-agent-destination-trigger]:h-7 [&_.ink-agent-destination-trigger]:rounded-lg">
              {children}
            </div>
            <Button
              variant="solid"
              shape="pill"
              iconOnly
              size="md"
              type="submit"
              aria-label={addLabel}
              title={submitTitle}
              className="size-7 shrink-0 p-1"
              disabled={!comment.trim() || addDisabled}
              onClick={(event) => {
                if (
                  onSend &&
                  (event.ctrlKey || event.metaKey) &&
                  !event.altKey &&
                  !event.shiftKey
                ) {
                  event.preventDefault();
                  if (comment.trim() && !addDisabled) {
                    onSend(comment);
                  }
                }
              }}
            >
              <ArrowUp aria-hidden="true" />
            </Button>
          </div>
        </div>
      </form>
    </Popover>
  );
}
