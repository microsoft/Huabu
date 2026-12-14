// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { FloatingFocusManager, useFloating } from '@floating-ui/react';
import {
  useEffect,
  useId,
  useMemo,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';

import { cn } from './cn';
import { ownsEscape } from './dialogEscape';

export type ModalProps = {
  isOpen: boolean;
  title?: string;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  onClose: () => void;

  /**
   * When provided, focus is moved here on open.
   * Useful for defaulting focus to the primary action.
   */
  initialFocusRef?: RefObject<HTMLElement | null>;

  /** Whether clicking the backdrop closes the modal. Defaults to `true`. */
  closeOnBackdropClick?: boolean;

  /** Whether pressing Escape closes the modal. Defaults to `true`. */
  closeOnEscape?: boolean;

  /**
   * Id of the element that names the dialog, for a caller that lays out its
   * own heading instead of passing `title`.
   */
  labelledBy?: string;

  /** Extra className(s) merged onto the dialog panel. */
  className?: string;

  /** Portal target. Defaults to `document.body`. */
  container?: Element;

  /** CSS z-index for the overlay container. Defaults to `9999`. */
  zIndex?: number;
};

export function Modal({
  isOpen,
  title,
  description,
  children,
  footer,
  onClose,
  initialFocusRef,
  closeOnBackdropClick = true,
  closeOnEscape = true,
  labelledBy: ownLabel,
  className,
  container,
  zIndex = 9999,
}: ModalProps) {
  const titleId = useId();
  const descriptionId = useId();

  const { refs, context } = useFloating({ open: isOpen });

  const labelledBy = useMemo(
    () => (title ? titleId : ownLabel),
    [title, titleId, ownLabel],
  );
  const describedBy = useMemo(
    () => (description ? descriptionId : undefined),
    [description, descriptionId],
  );

  useEffect(() => {
    if (!isOpen) return;

    const originalOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    return () => {
      document.body.style.overflow = originalOverflow;
    };
  }, [isOpen]);

  // Close on Escape
  useEffect(() => {
    if (!isOpen || !closeOnEscape) return;

    const onKeyDown = (e: KeyboardEvent) => {
      // Escape that ends an IME composition belongs to the field.
      if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229) return;
      // With another dialog open above or below, only the one in use closes.
      if (ownsEscape(refs.floating.current)) onClose();
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, closeOnEscape, onClose, refs.floating]);

  if (!isOpen) return null;

  return createPortal(
    <div
      className="bg-bg-default/80 animate-in fade-in fixed inset-0 top-[var(--window-chrome-height,0px)] flex items-center justify-center backdrop-blur-sm duration-200"
      style={{ zIndex }}
    >
      {/* Decorative backdrop; Escape is the keyboard equivalent. */}
      <div
        role="presentation"
        className="absolute inset-0"
        onClick={closeOnBackdropClick ? onClose : undefined}
      />

      <FloatingFocusManager
        context={context}
        initialFocus={initialFocusRef ?? refs.floating}
        restoreFocus
        closeOnFocusOut={false}
      >
        <div
          ref={refs.setFloating}
          role="dialog"
          aria-modal="true"
          aria-labelledby={labelledBy}
          aria-describedby={describedBy}
          tabIndex={-1}
          className={cn(
            'border-edge-default shadow-bottom animate-in zoom-in-95 bg-surface relative z-10 max-h-[calc(100dvh-var(--window-chrome-height,0px)-3rem)] w-96 max-w-[calc(100vw-3rem)] overflow-y-auto rounded-lg border p-6 duration-200',
            className,
          )}
        >
          {(title || description) && (
            <div className="mb-2">
              {title && (
                <h3
                  id={titleId}
                  className="text-fg-default text-md font-semibold"
                >
                  {title}
                </h3>
              )}
              {description && (
                <div
                  id={descriptionId}
                  className={cn('text-fg-muted mt-1 text-sm', !title && 'mt-0')}
                >
                  {description}
                </div>
              )}
            </div>
          )}

          {children}

          {footer && (
            <div className="mt-5 flex justify-end gap-2">{footer}</div>
          )}
        </div>
      </FloatingFocusManager>
    </div>,
    container ?? document.body,
  );
}
