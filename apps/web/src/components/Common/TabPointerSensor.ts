// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { PointerSensor, type PointerSensorProps } from '@dnd-kit/core';

export function subscribeToTabDragInterruption(
  cancel: () => void,
  ownerDocument: Document = document,
  ownerWindow: Window = window,
): () => void {
  const cancelOnHidden = () => {
    if (ownerDocument.visibilityState === 'hidden') cancel();
  };
  ownerWindow.addEventListener('blur', cancel);
  ownerDocument.addEventListener('visibilitychange', cancelOnHidden);
  return () => {
    ownerWindow.removeEventListener('blur', cancel);
    ownerDocument.removeEventListener('visibilitychange', cancelOnHidden);
  };
}

/** A first move this far from the press ... */
const STRAY_MOVE_MIN_DISTANCE_PX = 100;
/** ... and this soon after it cannot be a hand. */
const STRAY_MOVE_MAX_DELAY_MS = 50;

/**
 * Drops the misplaced first `pointermove` Electron sends after a press inside
 * a window drag region in macOS fullscreen on an external display
 * (electron/electron#55100). The move lands a display's offset away within a
 * few milliseconds, which would pass the drag activation distance and turn
 * every click on a Tab into a drag. Later moves are correct, so a real drag
 * still starts on the next one.
 *
 * Listens on the window in the capture phase, ahead of the sensor's own
 * document listeners.
 */
export function ignoreStrayFirstMove(
  press: Event,
  ownerWindow: Window = window,
): () => void {
  if (!('clientX' in press)) return () => {};
  const { clientX, clientY } = press as MouseEvent;
  const stop = () =>
    ownerWindow.removeEventListener('pointermove', onFirstMove, true);
  const onFirstMove = (move: PointerEvent) => {
    stop();
    if (
      move.timeStamp - press.timeStamp <= STRAY_MOVE_MAX_DELAY_MS &&
      Math.hypot(move.clientX - clientX, move.clientY - clientY) >=
        STRAY_MOVE_MIN_DISTANCE_PX
    ) {
      move.stopPropagation();
    }
  };
  ownerWindow.addEventListener('pointermove', onFirstMove, true);
  return stop;
}

export class TabPointerSensor extends PointerSensor {
  constructor(props: PointerSensorProps) {
    let unsubscribe = () => {};
    const onCancel = () => {
      unsubscribe();
      props.onCancel();
    };
    const onEnd = () => {
      unsubscribe();
      props.onEnd();
    };
    const onAbort = (id: Parameters<PointerSensorProps['onAbort']>[0]) => {
      unsubscribe();
      props.onAbort(id);
    };

    super({ ...props, onAbort, onCancel, onEnd });

    const ownerDocument =
      (
        props.event.target as
          | (EventTarget & { ownerDocument?: Document })
          | null
      )?.ownerDocument ?? document;
    const ownerWindow = ownerDocument.defaultView ?? window;
    const stopInterruption = subscribeToTabDragInterruption(
      () => {
        // Cancel the sensor itself so pending activation and listeners are cleared too.
        ownerDocument.dispatchEvent(new Event('pointercancel'));
      },
      ownerDocument,
      ownerWindow,
    );
    const stopStrayMove = ignoreStrayFirstMove(props.event, ownerWindow);
    unsubscribe = () => {
      stopInterruption();
      stopStrayMove();
    };
  }
}
