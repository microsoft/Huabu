// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useCallback, useEffect, useRef, useState } from 'react';

import type React from 'react';

/** A row of a tree as the keyboard sees it: the visible rows, in display order. */
export interface TreeNavRow {
  id: string;
  parentId: string | null | undefined;
  collapsible: boolean;
  collapsed: boolean;
}

export interface UseTreeKeyboardNavOptions {
  /** Every visible row, in display order. */
  rows: readonly TreeNavRow[];
  /** The element holding the rows; focus moves to a row found inside it. */
  containerRef: React.RefObject<HTMLElement | null>;
  /** The attribute on a row element that carries its id. */
  rowAttribute: string;
  /** Survives a remount: the focused row is written here and read back. */
  navigationState?: { focusedId: string | null };
  /**
   * The parent of a row that is no longer visible, so focus can fall back to
   * the nearest ancestor that is. Defaults to the visible rows' own parents.
   */
  parentOf?: (id: string) => string | null | undefined;
  /** Which row to fall back to, before the first, when focus has no ancestor. */
  isPreferred?: (id: string) => boolean;
  /** Enter or Space on a row. */
  onActivate: (id: string) => void;
  onSetCollapsed: (id: string, collapsed: boolean) => void;
}

/**
 * Roving-focus keyboard navigation of a WAI-ARIA tree, shared by the Layers
 * and Topics panels so their keys cannot drift apart. One row is the tab stop;
 * Up/Down/Home/End move focus over the visible rows; Right expands a collapsed
 * row or enters its first child; Left collapses an expanded row or goes to its
 * parent; Enter and Space activate. Selection, range selection and anything
 * else a panel does with a row stay with the panel.
 */
export function useTreeKeyboardNav({
  rows,
  containerRef,
  rowAttribute,
  navigationState,
  parentOf,
  isPreferred,
  onActivate,
  onSetCollapsed,
}: UseTreeKeyboardNavOptions) {
  // Every parent seen so far, so a row that has just disappeared can still be
  // traced to the ancestor that stays.
  const knownParents = useRef(new Map<string, string | null | undefined>());
  const [focusedId, setFocusedId] = useState<string | null>(
    () => navigationState?.focusedId ?? rows[0]?.id ?? null,
  );

  useEffect(() => {
    if (navigationState) navigationState.focusedId = focusedId;
  }, [focusedId, navigationState]);

  // The focused row left the list (collapsed away, filtered out, deleted):
  // keep the tab stop on the nearest ancestor that is still visible.
  useEffect(() => {
    for (const row of rows) knownParents.current.set(row.id, row.parentId);
    if (rows.length === 0) {
      setFocusedId(null);
      return;
    }
    const visible = new Set(rows.map((row) => row.id));
    if (focusedId && visible.has(focusedId)) return;

    const lookup = parentOf ?? ((id: string) => knownParents.current.get(id));
    let nextId = focusedId;
    while (nextId && !visible.has(nextId)) nextId = lookup(nextId) ?? null;
    setFocusedId(
      nextId ?? rows.find((row) => isPreferred?.(row.id))?.id ?? rows[0].id,
    );
  }, [focusedId, isPreferred, parentOf, rows]);

  const focusRow = useCallback(
    (id: string) => {
      setFocusedId(id);
      requestAnimationFrame(() => {
        const elements = containerRef.current?.querySelectorAll<HTMLElement>(
          `[${rowAttribute}]`,
        );
        for (const element of elements ?? []) {
          if (element.getAttribute(rowAttribute) === id) {
            element.focus();
            break;
          }
        }
      });
    },
    [containerRef, rowAttribute],
  );

  const onRowKeyDown = useCallback(
    (id: string, event: React.KeyboardEvent) => {
      // Keys typed in a control inside the row (a rename field) are its own.
      if (event.target !== event.currentTarget) return;
      const index = rows.findIndex((row) => row.id === id);
      if (index < 0) return;
      const row = rows[index];

      switch (event.key) {
        case 'Enter':
        case ' ':
          event.preventDefault();
          onActivate(id);
          return;
        case 'ArrowDown':
          event.preventDefault();
          if (index < rows.length - 1) focusRow(rows[index + 1].id);
          return;
        case 'ArrowUp':
          event.preventDefault();
          if (index > 0) focusRow(rows[index - 1].id);
          return;
        case 'Home':
          event.preventDefault();
          focusRow(rows[0].id);
          return;
        case 'End':
          event.preventDefault();
          focusRow(rows[rows.length - 1].id);
          return;
        case 'ArrowRight': {
          event.preventDefault();
          if (!row.collapsible) return;
          if (row.collapsed) {
            onSetCollapsed(id, false);
            return;
          }
          const firstChild = rows.find(
            (candidate) => candidate.parentId === id,
          );
          if (firstChild) focusRow(firstChild.id);
          return;
        }
        case 'ArrowLeft': {
          event.preventDefault();
          if (row.collapsible && !row.collapsed) {
            onSetCollapsed(id, true);
            return;
          }
          const parentId = row.parentId;
          if (parentId && rows.some((candidate) => candidate.id === parentId)) {
            focusRow(parentId);
          }
          return;
        }
        default:
      }
    },
    [focusRow, onActivate, onSetCollapsed, rows],
  );

  const tabIndexFor = useCallback(
    (id: string): 0 | -1 => (focusedId === id ? 0 : -1),
    [focusedId],
  );

  return { focusedId, setFocusedId, focusRow, onRowKeyDown, tabIndexFor };
}
