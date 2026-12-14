// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  createContext,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  type ReactNode,
  type RefObject,
} from 'react';

import { Modal } from '../Common/Modal';

/** What a step's layout needs from the dialog it is laid out in. */
interface OnboardingDialogContext {
  /** The id the dialog is named by; the step's heading carries it. */
  titleId: string;
  /** Where the dialog puts focus when it opens. */
  initialFocus: RefObject<HTMLElement | null>;
}

const DialogContext = createContext<OnboardingDialogContext | null>(null);

/** Ignored: the dialog offers no way out of its own. */
const stay = () => {};

interface OnboardingDialogProps {
  /**
   * What Escape does, for a step that may be left. Without it the dialog
   * cannot be dismissed: nothing works without what it asks for.
   */
  onEscape?: () => void;
  /** The current step, laid out by {@link OnboardingLayout}. */
  children: ReactNode;
}

/**
 * The first-run guide's one dialog, floating over the app. It stays mounted
 * while the steps inside it change, and its size is fixed, so going from one
 * step to the next moves nothing but the content. Clicking outside never
 * closes it.
 *
 * It sits below Settings and toasts, which may be opened from behind it.
 */
export function OnboardingDialog({
  onEscape,
  children,
}: OnboardingDialogProps) {
  const titleId = useId();
  const initialFocus = useRef<HTMLElement | null>(null);
  const context = useMemo(() => ({ titleId, initialFocus }), [titleId]);
  return (
    <Modal
      isOpen
      labelledBy={titleId}
      onClose={onEscape ?? stay}
      closeOnBackdropClick={false}
      closeOnEscape={onEscape !== undefined}
      initialFocusRef={initialFocus}
      zIndex={40}
      className="flex h-100 w-130 flex-col overflow-hidden rounded-xl p-0"
    >
      <DialogContext.Provider value={context}>
        {children}
      </DialogContext.Provider>
    </Modal>
  );
}

interface OnboardingLayoutProps {
  /** Where the guide is, in the top row's left corner. Absent outside it. */
  stepper?: ReactNode;
  /** A quiet control in the top row's right corner: the language, or Close. */
  corner?: ReactNode;
  /** The step's one heading. */
  title: string;
  /** What the step asks for: a field, a list. Scrolls when it does not fit. */
  children: ReactNode;
  /** One line under the content, such as why the step failed. */
  note?: ReactNode;
  /** The step's buttons. */
  actions: ReactNode;
  /** Where typing or pressing Enter starts when the step appears. */
  focusRef?: RefObject<HTMLElement | null>;
}

/**
 * How every step fills {@link OnboardingDialog}: a quiet row at the top
 * (progress on the left, the language or Close on the right), the heading,
 * the step's content, and the buttons at the bottom right. The row is kept
 * when it is empty, so each part keeps its place from step to step.
 */
export function OnboardingLayout({
  stepper,
  corner,
  title,
  children,
  note,
  actions,
  focusRef,
}: OnboardingLayoutProps) {
  const dialog = useContext(DialogContext);
  if (!dialog)
    throw new Error('OnboardingLayout must be inside OnboardingDialog');
  const { initialFocus } = dialog;
  // The dialog focuses this when it opens; a later step takes focus itself.
  useEffect(() => {
    initialFocus.current = focusRef?.current ?? null;
    focusRef?.current?.focus();
  }, [initialFocus, focusRef]);

  return (
    <>
      <div className="mt-5 flex h-7 shrink-0 items-center px-6">
        {stepper}
        <span className="flex-1" />
        {corner && <div className="-mr-1.5 flex items-center">{corner}</div>}
      </div>
      <h2
        id={dialog.titleId}
        className="text-fg-default mt-3 shrink-0 px-6 text-lg leading-7 font-semibold"
      >
        {title}
      </h2>
      {/* A scrolling box clips what is drawn outside its content, and a
          focus ring is: the box keeps room for one on every side, taken
          back from the space around it so nothing moves. */}
      <div className="-mx-1 mt-3 min-h-0 flex-1 overflow-y-auto px-7 py-1">
        {children}
        {note && <div className="mt-2">{note}</div>}
      </div>
      <div className="flex shrink-0 items-center justify-end gap-2 px-6 pt-4 pb-5">
        {actions}
      </div>
    </>
  );
}
