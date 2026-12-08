// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useEffect } from 'react';

/** The registry name, styled by `::highlight(comment-selection)` in index.css. */
const HIGHLIGHT_NAME = 'comment-selection';

/**
 * Keeps a range drawn as selected while a comment is being written. Moving
 * focus into the comment field clears the page's own selection, so the
 * passage the comment is about would otherwise stop being marked. Does
 * nothing where the CSS Custom Highlight API is missing.
 */
export function useCommentSelectionHighlight(range: Range | undefined): void {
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
    const highlight = new Highlight(range);
    highlights.set(HIGHLIGHT_NAME, highlight);
    return () => {
      // Only our own entry: another form may have replaced it already.
      if (highlights.get(HIGHLIGHT_NAME) === highlight) {
        highlights.delete(HIGHLIGHT_NAME);
      }
    };
  }, [range]);
}
