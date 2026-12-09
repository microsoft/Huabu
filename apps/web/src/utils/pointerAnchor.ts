// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Where the pointer last was when its primary button was released, which is
 * where a person's hand and eyes are after selecting text with the mouse.
 * Floating chrome for a selection opens there rather than at a corner of the
 * selection that may be far away (a selection of many lines, or one dragged
 * backwards).
 */
let lastRelease: { x: number; y: number } | null = null;

if (typeof document !== 'undefined') {
  document.addEventListener(
    'mouseup',
    (event) => {
      if (event.button === 0) {
        lastRelease = { x: event.clientX, y: event.clientY };
      }
    },
    true,
  );
}

/** How far outside a selection a release still counts as ending it. */
const SLACK_PX = 24;

/** Height assumed for the line of text the pointer is on. */
const LINE_PX = 20;

/**
 * A point as a reference rectangle: a zero-width box the height of a line,
 * centred on the point, so a panel placed below it clears the line.
 */
export function pointAnchor(x: number, y: number): DOMRect {
  return new DOMRect(x, y - LINE_PX / 2, 0, LINE_PX);
}

/**
 * Where a form opens after a button press: at the pointer, or at `fallback`
 * for a press from the keyboard, which has no point.
 */
export function pressAnchor(
  event: { detail: number; clientX: number; clientY: number },
  fallback: DOMRect | undefined,
): DOMRect | undefined {
  return event.detail > 0
    ? pointAnchor(event.clientX, event.clientY)
    : fallback;
}

/**
 * The reference to place chrome for `selection` by. When the mouse was last
 * released on or beside the selection, chrome lines up with that point
 * horizontally; vertically it sits under the release point if that is on the
 * selection's last line, else under the whole selection, so it never covers
 * selected text. A selection made by keyboard or touch has no release point,
 * so it is the selection itself.
 */
export function releaseAnchor<T extends DOMRect | undefined>(
  selection: T,
): DOMRect | T {
  if (!selection || !lastRelease) return selection;
  const { x, y } = lastRelease;
  const beside =
    x >= selection.left - SLACK_PX &&
    x <= selection.right + SLACK_PX &&
    y >= selection.top - SLACK_PX &&
    y <= selection.bottom + SLACK_PX;
  if (!beside) return selection;
  if (y >= selection.bottom - LINE_PX) return pointAnchor(x, y);
  return new DOMRect(x, selection.top, 0, selection.height);
}

/** Forgets the last release; for tests. */
export function resetPointerRelease(): void {
  lastRelease = null;
}
