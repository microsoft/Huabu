// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { toast } from '@/components/Common/Toast';
import { i18n } from '@/i18n';

import type { CanvasEditResult } from '@huabu/shared';

/** The hint a refused gesture shows, as a key of the `canvasGesture` texts. */
export type RefusedGestureHint = 'canvasGesture.refused';

/**
 * What to tell the person about a gesture the engine refused as a whole, or
 * `null` when there is nothing to tell.
 *
 * @param edit The engine's result for the gesture; `applied` is false.
 */
export function refusedGestureHint(
  edit: CanvasEditResult,
): RefusedGestureHint | null {
  // The target is gone already (deleted here or by another page, or a late
  // write to a removed node): there is nothing the person could do about it.
  if (edit.reason === 'not-found') return null;
  return 'canvasGesture.refused';
}

/** A key held down or a double press is one attempt. */
const REPEAT_WINDOW_MS = 1_500;

let lastHint: RefusedGestureHint | null = null;
let lastShownAt = 0;

/** Tell the person, once per attempt, that the gesture changed nothing. */
export function showRefusedGestureHint(hint: RefusedGestureHint): void {
  const now = Date.now();
  if (lastHint === hint && now - lastShownAt < REPEAT_WINDOW_MS) return;
  lastHint = hint;
  lastShownAt = now;
  // A warning toast dismisses itself (see `Toast`).
  toast(i18n.t(hint), { tone: 'warning' });
}
