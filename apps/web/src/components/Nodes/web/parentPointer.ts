// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useSyncExternalStore } from 'react';

/**
 * Whether a pointer is held down in the application's own document.
 *
 * A frame swallows the pointer events over it: a gesture that starts outside
 * a live page (resizing its node, dragging a selection, panning) stops being
 * reported the moment the pointer crosses the page. While a pointer is held
 * in this document, live pages therefore let it through. A press that starts
 * inside a page never reaches this document, so using the page is unaffected.
 */
let pressed = false;
const listeners = new Set<() => void>();
let attached = false;

function set(next: boolean) {
  if (pressed === next) return;
  pressed = next;
  for (const listener of listeners) listener();
}

function attach() {
  if (attached || typeof window === 'undefined') return;
  attached = true;
  const down = () => set(true);
  const up = () => set(false);
  // Capture: gesture code may stop the event before it would bubble here.
  window.addEventListener('pointerdown', down, true);
  window.addEventListener('pointerup', up, true);
  window.addEventListener('pointercancel', up, true);
  // A release outside the window is never reported.
  window.addEventListener('blur', up);
}

function subscribe(listener: () => void) {
  attach();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useParentPointerPressed(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => pressed,
    () => false,
  );
}
