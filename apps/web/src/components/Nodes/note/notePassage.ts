// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  findQuotation,
  quotationDisplayText,
  quotationText,
  type QuoteContext,
} from '@/components/Milkdown/quotationText';

type Point = { x: number; y: number };
const textBlocks = 'p,pre,th,td,h1,h2,h3,h4,h5,h6';
const mathSelector = '[data-note-math]';

function mathAt(node: Node) {
  return (node instanceof Element ? node : node.parentElement)?.closest(
    mathSelector,
  );
}

function read(node: Node): string {
  if (node instanceof Element && node.matches(mathSelector)) return '';
  if (node.nodeType === Node.TEXT_NODE)
    return quotationText(node.textContent ?? '');
  if (node instanceof HTMLBRElement) return '\n';
  if (node instanceof HTMLImageElement)
    return node.dataset.noteSrc
      ? `![${node.alt.replace(/[[\]\n]/g, ' ')}](${node.dataset.noteSrc})`
      : node.alt;
  const value = Array.from(node.childNodes, read).join('');
  return node instanceof Element && node.matches(textBlocks)
    ? value + '\n\n'
    : value;
}

export function notePassage(root: Element, range: Range) {
  if (!root.contains(range.commonAncestorContainer) || range.collapsed)
    return null;
  // Cloning a range wholly inside KaTeX would lose the outer math marker.
  if (mathAt(range.commonAncestorContainer)) return null;
  const text = read(range.cloneContents()).replace(/\n\n$/, '');
  if (!text.trim()) return null;
  const before = document.createRange();
  before.selectNodeContents(root);
  before.setEnd(range.startContainer, range.startOffset);
  const after = document.createRange();
  after.selectNodeContents(root);
  after.setStart(range.endContainer, range.endOffset);
  return {
    text,
    contextBefore: read(before.cloneContents()).replace(/\n\n$/, '').slice(-40),
    contextAfter: read(after.cloneContents()).slice(0, 40),
    rects: [...range.getClientRects()].filter((rect) => rect.width > 0),
  };
}

function caret(root: Element, point: Point) {
  const pos = document.caretPositionFromPoint?.(point.x, point.y);
  const range = pos
    ? document.createRange()
    : document.caretRangeFromPoint?.(point.x, point.y);
  if (pos && range) range.setStart(pos.offsetNode, pos.offset);
  if (!range || !root.contains(range.startContainer)) return null;
  range.collapse(true);
  return range;
}

// Retain the pressed character, not its screen position, while the Note scrolls.
const pressed = new WeakMap<Element, Range>();
const anchors = new WeakMap<Element, (index: number | null) => void>();

export function registerPassageAnchor(
  root: Element,
  setAnchor: (index: number | null) => void,
) {
  anchors.set(root, setAnchor);
  return () => {
    anchors.delete(root);
    pressed.delete(root);
  };
}

export function releaseNotePassage(node: Element) {
  const root = node.querySelector('[data-note-reader]');
  if (root && pressed.delete(root)) anchors.get(root)?.(null);
}

export function readerIn(node: Element) {
  const root = node.querySelector('[data-note-reader]');
  if (!root) return null;
  function between(start: Point | number, end: Point) {
    if (!root) return null;
    const a =
      typeof start === 'number' ? pressed.get(root) : caret(root, start);
    const b = caret(root, end);
    if (!a || !b || !root.contains(a.startContainer)) return null;
    const image = document.elementFromPoint(end.x, end.y);
    if (image instanceof HTMLImageElement && root.contains(image)) {
      if (a.comparePoint(image, 0) > 0) b.setStartAfter(image);
      else b.setStartBefore(image);
    }
    const [first, last] =
      a.compareBoundaryPoints(Range.START_TO_START, b) <= 0 ? [a, b] : [b, a];
    const range = first.cloneRange();
    range.setEnd(last.startContainer, last.startOffset);
    return range;
  }
  return {
    getDocumentPositionAt(point: Point) {
      const range = caret(root, point);
      if (!range) return null;
      pressed.set(root, range);
      const start = range.startContainer;
      const block = (
        start instanceof Element ? start : start.parentElement
      )?.closest<HTMLElement>('[data-note-block]');
      if (block) anchors.get(root)?.(Number(block.dataset.noteBlock));
      return range.startOffset;
    },
    getRangeRectsAtPoints(start: Point | number, end: Point) {
      return Array.from(between(start, end)?.getClientRects() ?? []).filter(
        (rect) => rect.width > 0,
      );
    },
    getTextRangeAtPoints(start: Point | number, end: Point) {
      const range = between(start, end);
      return range && notePassage(root, range);
    },
    getTextRangeOfElements(first: Element, last: Element) {
      const range = document.createRange();
      range.setStartBefore(first);
      range.setEndAfter(last);
      return notePassage(root, range);
    },
    getQuotationPlace(quote: string, context: QuoteContext) {
      const blocks = Array.from(root.querySelectorAll(textBlocks), (block) => {
        const walker = document.createTreeWalker(
          block,
          NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT,
          {
            acceptNode: (n) =>
              n instanceof Element && n.matches(mathSelector)
                ? NodeFilter.FILTER_REJECT
                : NodeFilter.FILTER_ACCEPT,
          },
        );
        const places: { node: Node; offset: number }[] = [];
        let text = '';
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
          const value = n instanceof HTMLBRElement ? '\n' : (n.nodeValue ?? '');
          for (let offset = 0; offset < value.length; offset++) {
            const space = /\s/.test(value[offset]);
            if (space && (!text || text.endsWith(' '))) continue;
            text += space ? ' ' : value[offset];
            places.push({ node: n, offset });
          }
        }
        return { block, text, places };
      });
      const run = findQuotation(
        blocks.map((b) => b.text),
        quotationDisplayText(quote),
        context,
      );
      if (!run) return null;
      const first = blocks[run.start],
        last = blocks[run.end];
      const row = first.block.closest('tr');
      const fullRow =
        !row ||
        (first.block === row.firstElementChild &&
          last.block === last.block.closest('tr')?.lastElementChild);
      if (run.whole && fullRow)
        return {
          whole: true,
          rects: [
            first.block.getBoundingClientRect(),
            last.block.getBoundingClientRect(),
          ],
        };
      const a = first.places[run.from],
        b = last.places[run.to - 1];
      const range = document.createRange();
      if (a.node instanceof HTMLBRElement) range.setStartBefore(a.node);
      else range.setStart(a.node, a.offset);
      if (b.node instanceof HTMLBRElement) range.setEndAfter(b.node);
      else range.setEnd(b.node, b.offset + 1);
      return {
        whole: false,
        rects: [...range.getClientRects()].filter((r) => r.width > 0),
      };
    },
  };
}
