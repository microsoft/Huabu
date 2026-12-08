// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/** Characters of context compared on each side to tell equal passages apart. */
const CONTEXT_CHARS = 40;

const WHITESPACE = /\s/;

/** Text with all whitespace removed, which is what passages are compared by. */
export const compact = (text: string) => text.replace(/\s+/g, '');

interface Flat {
  /** The text of `root` with whitespace removed. */
  text: string;
  /** Where each character of `text` is in the document. */
  at: Array<{ node: Text; offset: number }>;
}

function flatten(root: Element): Flat {
  const at: Flat['at'] = [];
  let text = '';
  const walker = root.ownerDocument.createTreeWalker(
    root,
    NodeFilter.SHOW_TEXT,
  );
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const data = node.nodeValue ?? '';
    // Marks drawn over the document are not part of what was quoted.
    if (node.parentElement?.closest('[data-annotation-marks]')) continue;
    for (let offset = 0; offset < data.length; offset += 1) {
      const char = data[offset] ?? '';
      if (WHITESPACE.test(char)) continue;
      text += char;
      at.push({ node: node as Text, offset });
    }
  }
  return { text, at };
}

/**
 * Where a quoted passage is now inside `root`, as a Range, or null when it is
 * not there. Whitespace and block boundaries are ignored on both sides, so a
 * passage captured across paragraphs, or from a text layer, is found again
 * after the document is re-rendered. A passage that occurs more than once is
 * told apart by the text around it, and is not found at all when that does not
 * single out one place.
 */
export function locateQuote(
  root: Element,
  quote: string,
  contextBefore = '',
  contextAfter = '',
): Range | null {
  const wanted = compact(quote);
  if (!wanted) return null;
  const flat = flatten(root);
  const before = compact(contextBefore).slice(-CONTEXT_CHARS);
  const after = compact(contextAfter).slice(0, CONTEXT_CHARS);
  let best: { index: number; score: number } | null = null;
  // How many places read as well as the best one; more than one is a guess.
  let leaders = 0;
  for (
    let index = flat.text.indexOf(wanted);
    index !== -1;
    index = flat.text.indexOf(wanted, index + 1)
  ) {
    const around = flat.text.slice(Math.max(0, index - before.length), index);
    const following = flat.text.slice(
      index + wanted.length,
      index + wanted.length + after.length,
    );
    const score =
      (before && around === before ? before.length : 0) +
      (after && following === after ? after.length : 0);
    if (!best || score > best.score) {
      best = { index, score };
      leaders = 1;
    } else if (score === best.score) {
      leaders += 1;
    }
  }
  // A wrong mark is worse than none: when the text around the passage does not
  // single out one place, say it is not found.
  if (!best || leaders > 1) return null;
  const first = flat.at[best.index];
  const last = flat.at[best.index + wanted.length - 1];
  if (!first || !last) return null;
  const range = root.ownerDocument.createRange();
  range.setStart(first.node, first.offset);
  range.setEnd(last.node, last.offset + 1);
  return range;
}
