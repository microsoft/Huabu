// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Whether Escape belongs to this dialog when several are open at once.
 *
 * Each dialog keeps focus inside itself while it is the one being used, so
 * the dialog holding focus is the one Escape closes; a dialog underneath it
 * stays. With focus in no dialog at all, Escape goes to a dialog only when it
 * is the single one open.
 */
export function ownsEscape(dialog: Element | null): boolean {
  if (!dialog) return false;
  const dialogs = [
    ...document.querySelectorAll('[role="dialog"][aria-modal="true"]'),
  ];
  const focused = document.activeElement;
  const holder = dialogs.find((open) => open.contains(focused));
  return holder ? holder === dialog : dialogs.length === 1;
}
