// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useEffect } from 'react';

import { locateQuote } from '@/utils/locateQuote';

/** The registry name, styled by `::highlight(comment-selection)` in index.css. */
const HIGHLIGHT_NAME = 'comment-selection';

/** What the passage was, to find it again once the page redraws it. */
export interface HighlightAnchor {
  /** The part of the page the passage lives in; defaults to the range's element. */
  root?: Element | null;
  quote: string;
  contextBefore: string;
  contextAfter: string;
}

/**
 * Keeps a passage drawn as selected while a comment is being written. Moving
 * focus into the comment field clears the page's own selection, so the
 * passage the comment is about would otherwise stop being marked.
 *
 * The page keeps changing under the form: a streaming reply is redrawn, a Note
 * is edited elsewhere, a PDF page is dropped when scrolled away and drawn
 * again. When that leaves the range empty or detached, the passage is looked
 * up again in its part of the page by its text and the mark moves there; if
 * it is not there, nothing is drawn until it is. Does nothing where the CSS
 * Custom Highlight API is missing.
 */
export function useCommentSelectionHighlight(
  range: Range | undefined,
  anchor: HighlightAnchor,
): void {
  const { quote, contextBefore, contextAfter } = anchor;
  const root = anchor.root;
  useEffect(() => {
    if (
      !range ||
      typeof CSS === 'undefined' ||
      !('highlights' in CSS) ||
      typeof Highlight === 'undefined'
    ) {
      return;
    }
    const highlights = CSS.highlights;
    const scope =
      root ??
      (range.commonAncestorContainer instanceof Element
        ? range.commonAncestorContainer
        : range.commonAncestorContainer.parentElement);
    let current = range;
    const highlight = new Highlight(current);
    highlights.set(HIGHLIGHT_NAME, highlight);

    const wanted = quote.replace(/\s+/g, '');
    // A range survives a redraw that rewrites its nodes in place, covering
    // other text; it is only the passage while it still reads as the passage.
    const intact = () =>
      !current.collapsed &&
      current.startContainer.isConnected &&
      current.endContainer.isConnected &&
      (!scope || scope.contains(current.commonAncestorContainer)) &&
      (!wanted || current.toString().replace(/\s+/g, '') === wanted);
    let frame: number | undefined;
    const refresh = () => {
      frame = undefined;
      if (intact() || !scope) return;
      const found = locateQuote(scope, quote, contextBefore, contextAfter);
      highlight.clear();
      if (found) {
        current = found;
        highlight.add(found);
      }
    };
    const observer = scope
      ? new MutationObserver((records) => {
          // Marks drawn over a document change it too; they are not content.
          if (
            records.every((record) =>
              (record.target instanceof Element
                ? record.target
                : record.target.parentElement
              )?.closest('[data-annotation-marks]'),
            )
          ) {
            return;
          }
          if (frame === undefined) frame = requestAnimationFrame(refresh);
        })
      : null;
    observer?.observe(scope ?? document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    return () => {
      observer?.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
      // Only our own entry: another form may have replaced it already.
      if (highlights.get(HIGHLIGHT_NAME) === highlight) {
        highlights.delete(HIGHLIGHT_NAME);
      }
    };
  }, [range, root, quote, contextBefore, contextAfter]);
}
