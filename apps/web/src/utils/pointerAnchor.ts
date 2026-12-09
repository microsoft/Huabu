// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Where the pointer last was when its primary button was released, which is
 * where a person's hand and eyes are after selecting text with the mouse.
 * Floating chrome for a selection opens there rather than at a corner of the
 * selection that may be far away (a selection of many lines, or one dragged
 * backwards).
 *
 * `rel` is the release point relative to the selection's top-left, recorded
 * the first time the point is matched to a selection, so chrome follows the
 * selection when the page scrolls instead of staying at stale coordinates.
 */
let lastRelease: {
  x: number;
  y: number;
  rel?: { dx: number; dy: number };
} | null = null;

const insideFloatingChrome = (target: EventTarget | null) =>
  target instanceof Element && !!target.closest('[data-floating-chrome]');

if (typeof document !== 'undefined') {
  // A new press starts a new gesture; presses on the chrome itself (its
  // buttons) neither end nor start a selection.
  // Touch and pen input also produce compatibility mouse events afterwards;
  // `touching` keeps those from being taken for a mouse release, and a
  // non-mouse press drops a release left by an earlier mouse selection.
  let touching = false;
  document.addEventListener(
    'pointerdown',
    (event) => {
      touching = event.pointerType !== 'mouse';
      if (touching && !insideFloatingChrome(event.target)) lastRelease = null;
    },
    true,
  );
  document.addEventListener(
    'mousedown',
    (event) => {
      if (
        event.button === 0 &&
        !touching &&
        !insideFloatingChrome(event.target)
      ) {
        lastRelease = null;
      }
    },
    true,
  );
  document.addEventListener(
    'mouseup',
    (event) => {
      if (
        event.button === 0 &&
        !touching &&
        !insideFloatingChrome(event.target)
      ) {
        lastRelease = { x: event.clientX, y: event.clientY };
      }
    },
    true,
  );
  // A selection changed from the keyboard has no pointer position.
  document.addEventListener(
    'keydown',
    (event) => {
      if (
        !['Shift', 'Control', 'Meta', 'Alt'].includes(event.key) &&
        !insideFloatingChrome(event.target)
      ) {
        lastRelease = null;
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
 * The reference to place chrome for `selection` by. When the mouse was
 * released on or beside the selection, chrome lines up with that point
 * horizontally; vertically it sits under the release point if that is on the
 * selection's last line, else under the whole selection, so it never covers
 * selected text. The reference always spans from the selection's top, so
 * flipping above clears the whole selection too. A selection made by keyboard
 * or touch has no release point, so it is the selection itself.
 */
export function releaseAnchor<T extends DOMRect | undefined>(
  selection: T,
): DOMRect | T {
  if (!selection || !lastRelease) return selection;
  let rel = lastRelease.rel;
  if (!rel) {
    const { x, y } = lastRelease;
    const beside =
      x >= selection.left - SLACK_PX &&
      x <= selection.right + SLACK_PX &&
      y >= selection.top - SLACK_PX &&
      y <= selection.bottom + SLACK_PX;
    if (!beside) return selection;
    rel = lastRelease.rel = {
      dx: x - selection.left,
      dy: y - selection.top,
    };
  }
  const x = selection.left + rel.dx;
  const y = selection.top + rel.dy;
  if (y >= selection.bottom - LINE_PX) {
    const bottom = y + LINE_PX / 2;
    return new DOMRect(
      x,
      selection.top,
      0,
      Math.max(bottom - selection.top, 0),
    );
  }
  return new DOMRect(x, selection.top, 0, selection.height);
}

/** Forgets the last release; for tests. */
export function resetPointerRelease(): void {
  lastRelease = null;
}
