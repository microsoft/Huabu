// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useEffect, useState } from 'react';
import { create } from 'zustand';

import {
  resolveInputMode,
  useToolStore,
  type EffectiveInputMode,
} from '@/store/toolStore';

export type InputMode = 'mouse' | 'touch' | 'pen';

const INPUT_MODES: ReadonlySet<InputMode> = new Set(['mouse', 'touch', 'pen']);

interface InputModeState {
  mode: InputMode;
}

/**
 * Tracks the most recent pointer input type (mouse / touch / pen).
 * Updated on every `pointerdown` in the capture phase so the value
 * reflects the *current* interaction, enabling seamless switching on
 * hybrid devices (e.g. Surface).
 */
export const useInputModeStore = create<InputModeState>(() => ({
  mode: 'mouse',
}));

/** Returns the current input mode reactively. */
export function useInputMode(): InputMode {
  return useInputModeStore((s) => s.mode);
}

/**
 * Reactive "am I currently using touch or pen?" signal that drives UI density
 * and pointer-appropriate affordances (handle sizes, shortcut hints, on-canvas
 * delete buttons, available tools, pan vs box-select, node draggability).
 *
 * It follows the *most recent* pointer so hybrid devices (e.g. Surface) switch
 * between desktop and touch experiences the moment the user changes pointer.
 * Mouse mode pins this to `false` because it ignores touchscreen and pen input
 * entirely.
 */
export function useIsNotMouse(): boolean {
  const effective = useEffectiveInputMode();
  const lastPointer = useInputMode();
  if (effective === 'mouse') return false;
  return lastPointer !== 'mouse';
}

export function detectTouchCapability(): boolean {
  if (typeof navigator === 'undefined' || typeof window === 'undefined') {
    return false;
  }
  return (
    navigator.maxTouchPoints > 0 ||
    window.matchMedia('(any-pointer: coarse)').matches
  );
}

/**
 * Record that a pointer of `type` is now driving the canvas.
 *
 * The single place that owns "a pointer was observed": it updates the live
 * pointer mode and, for a pen, the sticky `penObserved` flag that flips `auto`
 * routing into Pen mode. Called by the global `pointerdown` listener below and
 * by substitute pointer sources that bypass the browser's pointer stream (the
 * Sketch raw-touch stylus engine).
 */
export function observeInputPointer(type: InputMode): void {
  if (useInputModeStore.getState().mode !== type) {
    useInputModeStore.setState({ mode: type });
  }
  if (type === 'pen') useToolStore.getState().observePen();
}

/**
 * Non-reactive twin of {@link useEffectiveInputMode}, resolved from live store
 * state.
 *
 * Use it in an event handler whose own work just changed the inputs to the
 * resolution — a value captured during the previous render would be stale. The
 * hook remains the right choice for anything that should re-render on change.
 */
export function readEffectiveInputMode(): EffectiveInputMode {
  const { inputModePreference, penObserved } = useToolStore.getState();
  const lastPointer = useInputModeStore.getState().mode;
  return resolveInputMode(
    inputModePreference,
    detectTouchCapability() || lastPointer === 'touch' || lastPointer === 'pen',
    penObserved,
  );
}

export function readIsNotMouse(): boolean {
  return (
    readEffectiveInputMode() !== 'mouse' &&
    useInputModeStore.getState().mode !== 'mouse'
  );
}

export function useEffectiveInputMode(): EffectiveInputMode {
  const preference = useToolStore((state) => state.inputModePreference);
  const penObserved = useToolStore((state) => state.penObserved);
  const inputMode = useInputMode();
  const [touchCapable, setTouchCapable] = useState(detectTouchCapability);

  useEffect(() => {
    const query = window.matchMedia('(any-pointer: coarse)');
    const update = () => setTouchCapable(detectTouchCapability());
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);

  return resolveInputMode(
    preference,
    touchCapable || inputMode === 'touch' || inputMode === 'pen',
    penObserved,
  );
}
/**
 * Call once near the app root to install the global `pointerdown` listener.
 * Safe to call multiple times — the listener is idempotent.
 */
export function useInputModeListener(): void {
  useEffect(() => {
    const handler = (e: PointerEvent) => {
      const next = INPUT_MODES.has(e.pointerType as InputMode)
        ? (e.pointerType as InputMode)
        : 'mouse';
      // An untrusted pen event must not flip the sticky `penObserved` flag,
      // so it only updates the live mode.
      if (e.isTrusted || next !== 'pen') {
        observeInputPointer(next);
      } else if (useInputModeStore.getState().mode !== next) {
        useInputModeStore.setState({ mode: next });
      }
    };
    const press = (e: PointerEvent) => pressedPointers.add(e.pointerId);
    const release = (e: PointerEvent) => pressedPointers.delete(e.pointerId);
    window.addEventListener('pointerdown', handler, true);
    window.addEventListener('pointerdown', press, true);
    window.addEventListener('pointerup', release, true);
    window.addEventListener('pointercancel', release, true);
    // A release that happens while another window has focus never arrives.
    // Its pointer would stay "pressed" for good and hold back every later
    // settlement, so presses are abandoned when the window loses the user.
    const abandon = () => {
      if (pressedPointers.size === 0) return;
      pressedPointers.clear();
      window.dispatchEvent(new Event(PRESSES_ABANDONED_EVENT));
    };
    const abandonWhenHidden = () => {
      if (document.visibilityState === 'hidden') abandon();
    };
    window.addEventListener('blur', abandon);
    document.addEventListener('visibilitychange', abandonWhenHidden);
    return () => {
      window.removeEventListener('blur', abandon);
      document.removeEventListener('visibilitychange', abandonWhenHidden);
      window.removeEventListener('pointerdown', handler, true);
      window.removeEventListener('pointerdown', press, true);
      window.removeEventListener('pointerup', release, true);
      window.removeEventListener('pointercancel', release, true);
      pressedPointers.clear();
    };
  }, []);
}

/** Pointers currently held down, maintained by {@link useInputModeListener}. */
const pressedPointers = new Set<number>();
/** Fired on window when held pointers are given up without a release. */
const PRESSES_ABANDONED_EVENT = 'huabu:presses-abandoned';

/**
 * {@link useIsNotMouse}, except that while `active` is true a change made by a
 * press is adopted only after that press has ended.
 *
 * The pointer mode flips on `pointerdown`. Chrome that is positioned by the
 * mode would then move between the press and its release, and a control that
 * was under the pointer no longer is: the click lands on nothing. Pass
 * `active = false` while a floating surface is closed so it adopts the latest
 * pointer immediately before opening, then settles transitions while open.
 */
export function usePressSettledIsNotMouse(active = true): boolean {
  const live = useIsNotMouse();
  const [settled, setSettled] = useState(live);
  if (!active && settled !== live) {
    setSettled(live);
  }
  useEffect(() => {
    if (!active || settled === live) return;
    let timer: number | undefined;
    // Wait for every pointer, not the first to lift: on a hybrid device a
    // finger can come up while the mouse that pressed the chrome is still
    // down. The check itself is deferred past the click the last release
    // produces, which is dispatched in the same task as `pointerup`; by then
    // `pressedPointers` is current whatever order the listeners ran in, and
    // it also catches a press that began meanwhile.
    const adopt = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (pressedPointers.size === 0) setSettled(live);
      }, 0);
    };
    adopt();
    // Capture phase on window: a gesture handler that stops the release from
    // propagating must not leave the chrome at its old offset.
    window.addEventListener('pointerup', adopt, true);
    window.addEventListener('pointercancel', adopt, true);
    window.addEventListener(PRESSES_ABANDONED_EVENT, adopt);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('pointerup', adopt, true);
      window.removeEventListener('pointercancel', adopt, true);
      window.removeEventListener(PRESSES_ABANDONED_EVENT, adopt);
    };
  }, [active, live, settled]);
  return settled;
}
