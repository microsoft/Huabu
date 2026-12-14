// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useId, type ReactNode, type RefObject } from 'react';

import { Modal } from '../Common/Modal';

interface OnboardingLayoutProps {
  /** The step's one heading. */
  title: string;
  /** What the step asks for: a field, a list. Scrolls when it does not fit. */
  children: ReactNode;
  /** One line under the content, such as why the step failed. */
  note?: ReactNode;
  /** The step's buttons. */
  actions: ReactNode;
  /** Where typing starts when the step appears. */
  initialFocusRef?: RefObject<HTMLElement | null>;
}

/** The guide cannot be dismissed: nothing works without what it asks for. */
const stay = () => {};

/**
 * The dialog every first-run guide step is laid out in, floating over the
 * app. Its size is fixed so nothing moves between steps: a quiet row at the
 * top, the heading, the step's content, and the buttons at the bottom right.
 *
 * It sits below Settings and toasts, which may be opened from behind it.
 */
export function OnboardingLayout({
  title,
  children,
  note,
  actions,
  initialFocusRef,
}: OnboardingLayoutProps) {
  const titleId = useId();
  return (
    <Modal
      isOpen
      labelledBy={titleId}
      onClose={stay}
      closeOnBackdropClick={false}
      closeOnEscape={false}
      initialFocusRef={initialFocusRef}
      zIndex={40}
      className="flex h-100 w-130 flex-col overflow-hidden rounded-xl p-0"
    >
      <div className="mt-5 h-7 shrink-0 px-6" />
      <h2
        id={titleId}
        className="text-fg-default mt-3 shrink-0 px-6 text-lg leading-7 font-semibold"
      >
        {title}
      </h2>
      <div className="mt-4 min-h-0 flex-1 overflow-y-auto px-6">
        {children}
        {note && <div className="mt-2">{note}</div>}
      </div>
      <div className="flex shrink-0 items-center justify-end gap-2 px-6 py-5">
        {actions}
      </div>
    </Modal>
  );
}
