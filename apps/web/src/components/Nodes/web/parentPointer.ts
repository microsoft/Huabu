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
// The pointers now down in this document: with two touches down, lifting
// one must not hand the page back while the other still drags.
const held = new Set<number>();
let pressed = false;
const listeners = new Set<() => void>();
let attached = false;

function update() {
  const next = held.size > 0;
  if (pressed === next) return;
  pressed = next;
  for (const listener of listeners) listener();
}

function attach() {
  if (attached || typeof window === 'undefined') return;
  attached = true;
  const id = (event: Event) => (event as PointerEvent).pointerId ?? 0;
  const down = (event: Event) => {
    held.add(id(event));
    update();
  };
  const up = (event: Event) => {
    held.delete(id(event));
    update();
  };
  // Capture: gesture code may stop the event before it would bubble here.
  window.addEventListener('pointerdown', down, true);
  window.addEventListener('pointerup', up, true);
  window.addEventListener('pointercancel', up, true);
  // A release outside the window is never reported.
  window.addEventListener('blur', () => {
    held.clear();
    update();
  });
}

// Tracked from the moment the application loads, not from the first live
// page: a resize that grows a small node into a live page began before that
// page existed, and it must still find the pointer held.
attach();

function subscribe(listener: () => void) {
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
