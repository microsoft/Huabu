// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { ArrowUp } from 'lucide-react';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/Common/Button';
import { Popover } from '@/components/Common/Popover';
import { TextArea } from '@/components/Common/TextArea';
import {
  FORM_CONTROLS_ATTRIBUTE,
  FORM_CONTROLS_SCOPE,
} from '@/hooks/shortcuts/isEditableTarget';
import { useAutoSizeTextArea } from '@/hooks/useAutoSizeTextArea';
import { useCommentSelectionHighlight } from '@/hooks/useCommentSelectionHighlight';
import { usePressSettledIsNotMouse } from '@/hooks/useInputMode';
import { formatShortcut } from '@/utils/platform';
import { resolveDockBoundary } from '@/utils/selectionDock';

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
};

interface FragmentCommentPopoverProps {
  selection: FragmentCommentSelection;
  boundary?: HTMLElement | null;
  onAdd: (comment: string) => void;
  onSend?: (comment: string) => void;
  onDismiss: () => void;
  children?: ReactNode;
  addDisabled?: boolean;
  /**
   * The comment cannot be kept to be sent later (the Space Assistant takes it at
   * once): Enter and the button send it, and nothing offers to add it.
   */
  sendOnly?: boolean;
  /** The comment is being sent: it cannot be edited or sent again until that ends. */
  busy?: boolean;
}

export function FragmentCommentPopover({
  selection,
  boundary,
  onAdd,
  onSend,
  onDismiss,
  children,
  addDisabled = false,
  sendOnly = false,
  busy = false,
}: FragmentCommentPopoverProps) {
  const { t } = useTranslation();
  const [comment, setComment] = useState('');
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const docked = usePressSettledIsNotMouse();
  useAutoSizeTextArea(inputRef, comment, true);
  useCommentSelectionHighlight(selection.domRange);
  const addLabel = sendOnly ? t('chat.send') : t('messages.addCommentToInput');
  // What Enter and the button do; with `sendOnly` that is to send.
  const submit = sendOnly ? (onSend ?? onAdd) : onAdd;
  const submitTitle =
    onSend && !sendOnly
      ? t('messages.addCommentToInputShortcutHint', {
          shortcut: formatShortcut('Ctrl/Cmd+Enter'),
        })
      : addLabel;

  return (
    <Popover
      // Every mouse entry point opens the form 8px below the selection, flush
      // with its left edge; on touch/pen it docks centered at the bottom of
      // the active boundary ∩ visualViewport right above the soft keyboard.
      position={selection.position}
      referenceRect={docked ? undefined : selection.selectionRect}
      dock={docked ? 'bottom' : undefined}
      boundary={docked ? resolveDockBoundary(boundary) : undefined}
      placement="bottom-start"
      offset={{ x: 0, y: 8 }}
      onDismiss={onDismiss}
      className="w-80 rounded-2xl p-2"
      onOpenAutoFocus={() => inputRef.current?.focus({ preventScroll: true })}
    >
      <form
        className="flex flex-col"
        onSubmit={(event) => {
          event.preventDefault();
          if (comment.trim() && !addDisabled && !busy) submit(comment);
        }}
      >
        {/* The passage is already marked where it was selected, so the form
            does not repeat it; assistive technology still gets it. */}
        <figure className="sr-only">
          <figcaption>{t('messages.fragmentQuotedPassage')}</figcaption>
          <blockquote>{selection.text.trim()}</blockquote>
        </figure>
        {/* A white panel with the input box laid on it, so the form reads as its
            own layer over the content; the box holds the field and, in the row
            below it, the destination and the send control. */}
        <div className="border-edge-default bg-surface focus-within:border-info focus-within:ring-info-bg rounded-xl border p-3 transition-colors focus-within:ring-2">
          <TextArea
            ref={inputRef}
            rows={2}
            size="md"
            className="placeholder:text-fg-muted block max-h-[10lh] min-h-[2lh] w-full resize-none overflow-y-auto rounded-none border-0 bg-transparent p-0 focus:ring-0 [@media(pointer:coarse)]:text-base"
            aria-label={t('messages.fragmentComment')}
            placeholder={t('messages.fragmentCommentPlaceholder')}
            value={comment}
            readOnly={busy}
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
                if (comment.trim() && !addDisabled && !busy) {
                  (onSend ?? onAdd)(comment);
                }
                return;
              }
              if (event.shiftKey) return;
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }}
          />
          {/* Its controls own the keyboard: Delete or Undo with focus on the
              destination picker must not reach the Canvas behind the form. */}
          <div
            {...{ [FORM_CONTROLS_ATTRIBUTE]: FORM_CONTROLS_SCOPE }}
            className="mt-2 flex items-center justify-between gap-3"
          >
            <div className="flex min-w-0 flex-1 flex-col [&_.ink-agent-destination-trigger]:h-7 [&_.ink-agent-destination-trigger]:rounded-lg [&_button]:-ml-2.5">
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
              disabled={!comment.trim() || addDisabled || busy}
              onClick={(event) => {
                if (
                  onSend &&
                  !sendOnly &&
                  (event.ctrlKey || event.metaKey) &&
                  !event.altKey &&
                  !event.shiftKey
                ) {
                  event.preventDefault();
                  if (comment.trim() && !addDisabled && !busy) {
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
