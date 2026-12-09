// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

export interface RowSelectionInput {
  /** The row that was clicked. */
  id: string;
  shift: boolean;
  /** Cmd (macOS) or Ctrl. */
  multi: boolean;
  /** The row a range extends from, if one was set. */
  anchor: string | null;
  /** The visible rows, in display order. */
  visibleIds: readonly string[];
  /** The ids that are selected before this click. */
  currentSelected: readonly string[];
}

/**
 * The selection a modified click on a tree row produces, shared by the Layers
 * and Topics panels so they select alike: Cmd/Ctrl toggles the row, Shift
 * replaces the selection with the range from the anchor, and Shift+Cmd/Ctrl
 * adds that range to it. The anchor is kept by a range so it can be extended
 * again, and moves to the clicked row otherwise.
 */
export function computeRowSelection({
  id,
  shift,
  multi,
  anchor,
  visibleIds,
  currentSelected,
}: RowSelectionInput): { targetIds: string[]; nextAnchor: string } {
  if (shift && anchor) {
    const anchorIdx = visibleIds.indexOf(anchor);
    const clickIdx = visibleIds.indexOf(id);
    if (anchorIdx === -1 || clickIdx === -1) {
      // The anchor went off-screen (collapsed away or filtered): fall back to
      // a plain single select and restart the range here.
      return { targetIds: [id], nextAnchor: id };
    }
    const [lo, hi] =
      anchorIdx <= clickIdx ? [anchorIdx, clickIdx] : [clickIdx, anchorIdx];
    const range = visibleIds.slice(lo, hi + 1);
    const targetIds = multi
      ? Array.from(new Set([...currentSelected, ...range]))
      : Array.from(new Set(range));
    return { targetIds, nextAnchor: anchor };
  }
  if (multi) {
    const targetIds = currentSelected.includes(id)
      ? currentSelected.filter((selected) => selected !== id)
      : [...currentSelected, id];
    return { targetIds, nextAnchor: id };
  }
  return { targetIds: [id], nextAnchor: id };
}
