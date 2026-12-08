// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useEffect } from 'react';

import { compact, locateQuote } from '@/utils/locateQuote';

/** The registry name, styled by `::highlight(comment-selection)` in index.css. */
const HIGHLIGHT_NAME = 'comment-selection';

/** Characters of surrounding text kept to tell equal passages apart. */
const CONTEXT_CHARS = 40;

const PAGE = '[data-pdf-page-index]';

const elementOf = (node: Node) =>
  node instanceof Element ? node : node.parentElement;

/** The text of `root` before and after a range, with whitespace removed. */
function surroundings(root: Element, range: Range) {
  const before = root.ownerDocument.createRange();
  before.selectNodeContents(root);
  before.setEnd(range.startContainer, range.startOffset);
  const after = root.ownerDocument.createRange();
  after.selectNodeContents(root);
  after.setStart(range.endContainer, range.endOffset);
  return {
    before: compact(before.toString()).slice(-CONTEXT_CHARS),
    after: compact(after.toString()).slice(0, CONTEXT_CHARS),
  };
}

/**
 * Keeps a passage drawn as selected while a comment is being written. Moving
 * focus into the comment field clears the page's own selection, so the
 * passage the comment is about would otherwise stop being marked.
 *
 * The page keeps changing under the form: a streaming reply is redrawn, a Note
 * is edited elsewhere, a PDF page is dropped when scrolled away and drawn
 * again. When that leaves the range empty, detached, or covering other text,
 * the passage is looked up again by the text the range had, in its part of the
 * page (for a PDF, only on the page it was selected on), and the mark moves
 * there; while it is not there nothing is drawn. The text is read from the page
 * itself, so whatever the page renders for it (a formula, a picture) matches.
 * Does nothing where the CSS Custom Highlight API is missing.
 *
 * `root` is the part of the page the passage lives in; it defaults to the
 * element the range is in.
 */
export function useCommentSelectionHighlight(
  range: Range | undefined,
  root?: Element | null,
): void {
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
    const scope = root ?? elementOf(range.commonAncestorContainer);
    const wanted = compact(range.toString());
    // A PDF page is dropped and drawn again; the passage belongs to the page
    // it was selected on, not to the same words on another one.
    const pages = [
      ...new Set(
        [range.startContainer, range.endContainer].flatMap((node) => {
          const index = elementOf(node)
            ?.closest(PAGE)
            ?.getAttribute('data-pdf-page-index');
          return typeof index === 'string' ? [index] : [];
        }),
      ),
    ];
    const context = surroundings(
      elementOf(range.startContainer)?.closest(PAGE) ?? scope ?? document.body,
      range,
    );
    let current = range;
    const highlight = new Highlight(current);
    highlights.set(HIGHLIGHT_NAME, highlight);

    // A range survives a redraw that rewrites its nodes in place, covering
    // other text; it is only the passage while it still reads as the passage.
    const intact = () =>
      !current.collapsed &&
      current.startContainer.isConnected &&
      current.endContainer.isConnected &&
      (!scope || scope.contains(current.commonAncestorContainer)) &&
      (!wanted || compact(current.toString()) === wanted);
    const find = (): Range | null => {
      if (!scope || !wanted) return null;
      if (pages.length === 0) {
        return locateQuote(scope, wanted, context.before, context.after);
      }
      for (const index of pages) {
        const page = scope.querySelector(
          `${PAGE}[data-pdf-page-index="${index}"]`,
        );
        const found =
          page && locateQuote(page, wanted, context.before, context.after);
        if (found) return found;
      }
      return null;
    };
    let frame: number | undefined;
    const refresh = () => {
      frame = undefined;
      if (intact()) return;
      const found = find();
      highlight.clear();
      if (found) {
        current = found;
        highlight.add(found);
      } else {
        // Not found: an empty range, so the next change is looked at again even
        // if the old nodes happen to read as the passage once more.
        current = current.cloneRange();
        current.collapse(true);
      }
    };
    const observer = scope
      ? new MutationObserver((records) => {
          // Marks drawn over a document change it too; they are not content.
          if (
            records.every((record) =>
              elementOf(record.target)?.closest('[data-annotation-marks]'),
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
  }, [range, root]);
}
