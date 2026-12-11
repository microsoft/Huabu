// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Returns true when the target is an editable element
 * (input / textarea / contentEditable / role="textbox").
 *
 * Shared between the page-level and canvas-level shortcut hooks so we
 * skip handling keystrokes when the user is actually typing.
 */
export function isEditableTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  const tag = el?.tagName?.toLowerCase();
  if (tag === 'input' || tag === 'textarea') return true;
  return (
    el?.isContentEditable || el?.getAttribute?.('role') === 'textbox' || false
  );
}

/**
 * Marks the non-text controls of a floating form (the comment form's
 * destination picker and send button) as keyboard-owned by that form. The
 * form's text field is deliberately not inside it: editable targets already
 * keep their own keys.
 */
export const FORM_CONTROLS_ATTRIBUTE = 'data-shortcut-scope';
export const FORM_CONTROLS_SCOPE = 'form-controls';

export function isOutsideCanvasInteraction(
  target: EventTarget | null,
): boolean {
  return (
    target instanceof Element &&
    !!target.closest(
      `[data-canvas-panel], [role="dialog"], [role="menu"], [role="listbox"], [${FORM_CONTROLS_ATTRIBUTE}="${FORM_CONTROLS_SCOPE}"]`,
    )
  );
}
