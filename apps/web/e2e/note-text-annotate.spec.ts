// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { expect, test } from '@playwright/test';

import { openNewCanvas, personEdits } from './helpers';
import { armAnnotate, comment, drag, staged } from './webPageAnnotate';

import type * as ArtifactModule from '../src/api/artifact';
import type { Locator, Page } from '@playwright/test';

const NOTE_ID = 'node-annotate-note-text';

test.use({ hasTouch: false, isMobile: false });

/**
 * Where a stretch of a rendered paragraph's text is on screen: the box of
 * the characters from `from` up to `to`.
 */
function textBox(paragraph: Locator, from: string, to: string) {
  return paragraph.evaluate(
    (element, { from, to }) => {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      let start: { node: Node; offset: number } | null = null;
      let end: { node: Node; offset: number } | null = null;
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const text = node.nodeValue ?? '';
        if (!start && text.includes(from))
          start = { node, offset: text.indexOf(from) };
        if (text.includes(to))
          end = { node, offset: text.indexOf(to) + to.length };
      }
      if (!start || !end) throw new Error('Text not found');
      range.setStart(start.node, start.offset);
      range.setEnd(end.node, end.offset);
      const first = range.getClientRects()[0];
      const rects = range.getClientRects();
      const last = rects[rects.length - 1];
      return {
        start: { x: first.left + 1, y: first.top + first.height / 2 },
        end: { x: last.right - 1, y: last.top + last.height / 2 },
      };
    },
    { from, to },
  );
}

async function openSpace(page: Page) {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openNewCanvas(page);
  await page.keyboard.press('Escape');
  const canvasId = page.url().split('/canvas/')[1]?.split(/[?#]/)[0];
  if (!canvasId) throw new Error('Missing Space');
  return canvasId;
}

async function addNote(
  page: Page,
  canvasId: string,
  content: string,
  height: number,
) {
  const response = await page.request.post(`/api/canvas/${canvasId}/execute`, {
    data: {
      edits: personEdits([
        {
          type: 'CREATE_NODES',
          nodes: [
            {
              id: NOTE_ID,
              nodeType: 'note',
              data: { label: 'Plan', content },
              position: { x: 80, y: 80 },
              size: { width: 520, height },
            },
          ],
        },
      ]),
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
  const note = page.locator(`.react-flow__node[data-id="${NOTE_ID}"]`);
  await expect(note.locator('.ProseMirror p').first()).toBeVisible();
  return note;
}

/**
 * Where the characters `from` up to `to` of a rendered element's first text
 * are on screen.
 */
function charsBox(element: Locator, from: number, to: number) {
  return element.evaluate(
    (node, { from, to }) => {
      const text = document
        .createTreeWalker(node, NodeFilter.SHOW_TEXT)
        .nextNode();
      if (!text) throw new Error('No text');
      const range = document.createRange();
      range.setStart(text, from);
      range.setEnd(text, to);
      const rect = range.getBoundingClientRect();
      return {
        start: { x: rect.left + 1, y: rect.top + rect.height / 2 },
        end: { x: rect.right - 1, y: rect.top + rect.height / 2 },
      };
    },
    { from, to },
  );
}

async function dragBetween(
  page: Page,
  start: { x: number; y: number },
  end: { x: number; y: number },
) {
  await drag(page, {
    x: start.x,
    y: start.y,
    width: end.x - start.x,
    height: end.y - start.y,
  });
}

test('a drag that begins on text in a Note quotes the passage, pictures and all', async ({
  page,
}) => {
  const canvasId = await openSpace(page);
  const picture = await page.evaluate(async (id) => {
    const artifactPath = '/src/api/artifact.ts';
    const { uploadImage } = (await import(
      artifactPath
    )) as typeof ArtifactModule;
    const canvas = document.createElement('canvas');
    canvas.width = 120;
    canvas.height = 60;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Missing 2D context');
    context.fillStyle = '#3b6fd4';
    context.fillRect(0, 0, 120, 60);
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/png'),
    );
    if (!blob) throw new Error('Missing PNG');
    return uploadImage(
      new File([blob], 'small.png', { type: 'image/png' }),
      id,
    );
  }, canvasId);
  // Tall enough to show the whole document once the picture has loaded:
  // only what is on show can be picked.
  const note = await addNote(
    page,
    canvasId,
    `Alpha beta gamma delta epsilon zeta.\n\n![](${picture})\n\nSecond paragraph with more words in it.\n\nA long paragraph that wraps onto a second line, so that there is leading between its two lines to press on and the press counts as on the nearer line.`,
    420,
  );
  const first = note.locator('.ProseMirror p', { hasText: 'Alpha' });
  const second = note.locator('.ProseMirror p', {
    hasText: 'Second paragraph',
  });
  await expect(note.locator('.ProseMirror img[src]')).toHaveJSProperty(
    'complete',
    true,
  );
  const destination = await armAnnotate(page, canvasId);

  // Within one line: the words dragged over, not the paragraph.
  const words = await textBox(first, 'beta', 'delta');
  await page.mouse.move(words.start.x, words.start.y);
  await page.mouse.down();
  await page.mouse.move(words.end.x, words.end.y, { steps: 6 });
  // The passage is shown as it is picked: lines of text, not a rectangle.
  await expect(page.locator('[data-annotate-preview="text"]')).toHaveCount(1);
  await page.mouse.up();
  await comment(page, 'Tighten this');
  let comments = await staged(page, destination.threadId);
  expect(comments).toHaveLength(1);
  expect(comments[0]).toMatchObject({
    quote: 'beta gamma delta',
    // As the expanded Note gives it: the text before, spacing included.
    contextBefore: 'Alpha ',
    source: { kind: 'note', nodeId: NOTE_ID },
  });
  expect(comments[0]?.contextAfter).toContain('epsilon zeta.');

  // The Note marks the words quoted, not the paragraph they are in.
  const mark = note.locator('[data-annotation-mark="staged"]');
  await expect(mark).toHaveCount(1);
  const marked = await mark.boundingBox();
  expect(marked?.x).toBeCloseTo(words.start.x - 1, 0);
  expect((marked?.x ?? 0) + (marked?.width ?? 0)).toBeCloseTo(
    words.end.x + 1,
    0,
  );

  // Across the picture, into the next paragraph: the picture is quoted too.
  const from = await textBox(first, 'epsilon', 'epsilon');
  const to = await textBox(second, 'Second', 'paragraph');
  await dragBetween(page, from.start, to.end);
  await comment(page, 'Do these belong together?');
  comments = await staged(page, destination.threadId);
  expect(comments).toHaveLength(2);
  const quote = comments[1]?.quote ?? '';
  expect(quote.startsWith('epsilon zeta.')).toBe(true);
  expect(quote).toContain(picture);
  expect(quote).toMatch(/Second paragraph$/);
  expect(comments[1]?.source).toMatchObject({ kind: 'note', nodeId: NOTE_ID });

  // Released on the picture itself: the picture is part of the passage,
  // whichever half of it the pointer came to rest on.
  const image = await note.locator('.ProseMirror img[src]').boundingBox();
  if (!image) throw new Error('Missing picture');
  await dragBetween(page, from.start, {
    x: image.x + image.width * 0.25,
    y: image.y + image.height * 0.25,
  });
  await comment(page, 'And this picture?');
  comments = await staged(page, destination.threadId);
  expect(comments).toHaveLength(3);
  expect(comments[2]?.quote.startsWith('epsilon zeta.')).toBe(true);
  expect(comments[2]?.quote).toContain(picture);

  // A rectangle begun in the margin, over the first paragraph and the
  // picture under it: blocks are quoted, and the picture is one of them.
  const firstBox = await first.boundingBox();
  if (!firstBox) throw new Error('Missing paragraph');
  await dragBetween(
    page,
    { x: firstBox.x - 8, y: firstBox.y + 2 },
    { x: image.x + image.width * 0.5, y: image.y + image.height * 0.5 },
  );
  await comment(page, 'Both of these');
  comments = await staged(page, destination.threadId);
  expect(comments).toHaveLength(4);
  expect(
    comments[3]?.quote.startsWith('Alpha beta gamma delta epsilon zeta.'),
  ).toBe(true);
  expect(comments[3]?.quote).toContain(picture);

  // Between two lines of a paragraph: the leading belongs to the nearer
  // line, so the press is on text and picks a passage, not the block.
  const long = note.locator('.ProseMirror p', { hasText: 'A long paragraph' });
  const whole = (await long.innerText()).trim();
  const leading = await long.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const lines = [...range.getClientRects()];
    const first = lines[0];
    const second = lines.find((line) => line.top > first.top + 2);
    if (!second) throw new Error('The paragraph did not wrap');
    return {
      x: first.left + 40,
      // Just under the first line's letters, above the second's.
      y: first.bottom + Math.max(1, (second.top - first.bottom) / 2),
      between: second.top - first.bottom,
    };
  });
  await dragBetween(
    page,
    { x: leading.x, y: leading.y },
    { x: leading.x + 150, y: leading.y },
  );
  await comment(page, 'Shorter');
  comments = await staged(page, destination.threadId);
  expect(comments).toHaveLength(5);
  const picked = comments[4]?.quote ?? '';
  expect(picked.length).toBeGreaterThan(3);
  expect(picked.length).toBeLessThan(whole.length / 2);
  expect(whole).toContain(picked);
});

test('a passage is marked where it lies: the right one of equal words, each cell of a row, typed image syntax', async ({
  page,
}) => {
  const canvasId = await openSpace(page);
  const note = await addNote(
    page,
    canvasId,
    [
      'Intro',
      'word word',
      'Alpha same tail.',
      'Beta same tail.',
      '| Alpha | Beta |\n| --- | --- |\n| Gamma | Delta |',
      // Image syntax someone typed, shown as text.
      'Typed !\\[alt](a.png) here.',
    ].join('\n\n'),
    560,
  );
  const destination = await armAnnotate(page, canvasId);
  const lines = note.locator('[data-annotation-line]');
  const marks = note.locator('[data-annotation-mark="staged"]');

  // The second of two equal words: the context tells them apart, though it
  // begins in the paragraph before.
  const repeated = note.locator('.ProseMirror p', { hasText: 'word word' });
  const second = await charsBox(repeated, 5, 9);
  await dragBetween(page, second.start, second.end);
  await comment(page, 'This one');
  expect((await staged(page, destination.threadId))[0]?.quote).toBe('word');
  await expect(lines).toHaveCount(1);
  expect((await lines.first().boundingBox())?.x).toBeCloseTo(
    second.start.x - 1,
    0,
  );

  // Across two cells of a row: each cell's part is marked, not the row.
  const gamma = await charsBox(
    note.locator('.ProseMirror td', { hasText: 'Gamma' }),
    2,
    5,
  );
  const delta = await charsBox(
    note.locator('.ProseMirror td', { hasText: 'Delta' }),
    0,
    2,
  );
  await dragBetween(page, gamma.start, delta.end);
  await comment(page, 'These two');
  const cells = (await staged(page, destination.threadId))[1]?.quote ?? '';
  expect(cells.replace(/\s+/g, ' ')).toBe('mma De');
  await expect(lines).toHaveCount(3);
  expect((await lines.nth(1).boundingBox())?.x).toBeCloseTo(
    gamma.start.x - 1,
    0,
  );

  // A paragraph holding typed image syntax, quoted whole from the margin:
  // the quotation escapes the syntax, and the paragraph is still marked.
  const typed = note.locator('.ProseMirror p', { hasText: 'Typed' });
  const box = await typed.boundingBox();
  if (!box) throw new Error('Missing paragraph');
  await dragBetween(
    page,
    { x: box.x - 8, y: box.y + 2 },
    { x: box.x + 60, y: box.y + box.height - 2 },
  );
  await comment(page, 'What is this?');
  expect((await staged(page, destination.threadId))[2]?.quote).toBe(
    'Typed !\\[alt](a.png) here.',
  );
  await expect(marks).toHaveCount(4);

  // A word that an earlier paragraph also holds: marked in its own.
  const beta = await charsBox(
    note.locator('.ProseMirror p', { hasText: 'Beta same' }),
    5,
    9,
  );
  await dragBetween(page, beta.start, beta.end);
  await comment(page, 'This same');
  expect((await staged(page, destination.threadId))[3]?.quote).toBe('same');
  await expect(lines).toHaveCount(4);
  const sameLine = await lines.nth(3).boundingBox();
  expect(sameLine?.x).toBeCloseTo(beta.start.x - 1, 0);
  expect(Math.abs((sameLine?.y ?? 0) - beta.start.y)).toBeLessThan(20);

  // From a cell of one row to a cell of the next: marked where it lies,
  // though the quotation writes four cells and the rows are two blocks.
  const alpha = await charsBox(
    note.locator('.ProseMirror th, .ProseMirror td', { hasText: 'Alpha' }),
    2,
    5,
  );
  await dragBetween(page, alpha.start, delta.end);
  await comment(page, 'Both rows');
  const rows = (await staged(page, destination.threadId))[4]?.quote ?? '';
  expect(rows.replace(/\s+/g, ' ')).toBe('pha Beta Gamma De');
  await expect.poll(() => lines.count()).toBeGreaterThan(5);
  // Only the paragraph quoted whole is tinted as a block.
  await expect(
    note.locator('[data-annotation-mark="staged"]:not([data-annotation-line])'),
  ).toHaveCount(1);
});

test('a short passage stays highlighted after zoom inside a tall Note', async ({
  page,
}) => {
  const canvasId = await openSpace(page);
  const note = await addNote(page, canvasId, 'Intro\n\nFind this word.', 560);
  const destination = await armAnnotate(page, canvasId);
  const paragraph = note.locator('.ProseMirror p').nth(1);
  const word = await charsBox(paragraph, 10, 14);
  await dragBetween(page, word.start, word.end);
  await comment(page, 'Highlight word');
  const line = note.locator('[data-annotation-line]');
  await expect(line).toBeVisible();
  const move = (x: number) =>
    page.evaluate(async (x) => {
      const path = '/src/store/canvasStore.ts';
      const { default: canvas } = await import(path);
      await canvas.getState().rfInstance.setViewport({ x, y: 100, zoom: 0.4 });
    }, x);
  await move(100);
  await expect(paragraph).toHaveCSS('font-size', '30px');
  await expect
    .poll(async () => {
      const box = await line.boundingBox();
      const text = await charsBox(paragraph, 10, 14);
      return box ? Math.abs(box.x - (text.start.x - 1)) : Infinity;
    })
    .toBeLessThan(1);
  await move(-5000);
  await expect(paragraph).toHaveCount(0);
  expect((await staged(page, destination.threadId))[0]?.quote).toBe('word');
  await move(100);
  await expect(line).toBeVisible();
});

test('the reader preserves Note formatting and excludes formulas from marked quotes', async ({
  page,
}) => {
  const canvasId = await openSpace(page);
  const note = await addNote(
    page,
    canvasId,
    [
      '**工单比对话活得久。**DeepSeek 原型里',
      '<span data-huabu-text-color="orange" style="display:none">Orange</span> <span data-sediment-background-color="blue">Blue</span>',
      '| Value |\n| --- |\n| <br /> |',
      'Before alpha \\(x^2\\) beta after.',
      '\\[y^2\\]',
    ].join('\n\n'),
    560,
  );
  const reader = note.locator('.ProseMirror');
  await expect(reader.locator('strong')).toHaveText('工单比对话活得久。');
  await expect(reader.locator('strong')).toHaveCSS('font-weight', '600');
  await expect(
    reader.locator('[data-huabu-text-color="orange"]'),
  ).toBeVisible();
  await expect(
    reader.locator('[data-huabu-background-color="blue"]'),
  ).toHaveText('Blue');
  await expect(reader.locator('td br')).toHaveCount(1);
  await expect(reader.locator('.katex')).toHaveCount(2);
  const destination = await armAnnotate(page, canvasId);
  const words = await textBox(
    reader.locator('p', { hasText: 'Before' }),
    'alpha',
    'beta',
  );
  await dragBetween(page, words.start, words.end);
  await comment(page, 'Across math');
  expect((await staged(page, destination.threadId))[0]?.quote).toBe(
    'alpha  beta',
  );
  await expect(note.locator('[data-annotation-line]').first()).toBeVisible();
});

test('a passage keeps its first character when the Note scrolls under the pointer', async ({
  page,
}) => {
  const canvasId = await openSpace(page);
  // Short, so its document scrolls.
  const note = await addNote(
    page,
    canvasId,
    Array.from(
      { length: 50 },
      (_, index) => `Paragraph number ${index + 1}.`,
    ).join('\n\n'),
    200,
  );
  const destination = await armAnnotate(page, canvasId);
  // A click selects the Note, and a selected Note scrolls by wheel.
  const first = note.locator('.ProseMirror p').first();
  const last = note.getByText('Paragraph number 50.', { exact: true });
  const click = await charsBox(first, 0, 9);
  await page.mouse.click(click.start.x, click.start.y);
  await expect(note).toHaveClass(/selected/);

  const pressed = await charsBox(first, 10, 16);
  await page.mouse.move(pressed.start.x, pressed.start.y);
  await page.mouse.down();
  await page.mouse.wheel(0, 3000);
  await expect(last).toBeInViewport();
  const released = await charsBox(last, 0, 9);
  await page.mouse.move(released.end.x, released.end.y, { steps: 6 });
  await page.mouse.up();
  await comment(page, 'From here');
  const quote = (await staged(page, destination.threadId))[0]?.quote ?? '';
  // From the character pressed, not from whatever is now under that point.
  expect(quote.startsWith('number 1.')).toBe(true);
  expect(quote).toContain('Paragraph number 25.');
  expect(quote).toContain('Paragraph number 49.');
  expect(quote.endsWith('Paragraph')).toBe(true);
});

test('a block of any kind quoted whole is marked as one block', async ({
  page,
}) => {
  const canvasId = await openSpace(page);
  const note = await addNote(
    page,
    canvasId,
    [
      'Before all.',
      // What is drawn differs from what is quoted: a break, a code block's
      // own chrome, a rendered formula.
      'Line one\\\nline two',
      '```js\nconst a = 1;\n  return a;\n```',
      '- item one\n  - nested item\n- item two',
      '> quoted words here',
      'Inline `code` and $x^2$ math and [a link](https://example.com).',
      '- [ ] task one\n- [x] task done',
      '| H1 | H2 |\n| --- | --- |\n| alpha | b |',
      'After all.',
    ].join('\n\n'),
    900,
  );
  await expect(note.locator('.ProseMirror .katex').first()).toBeVisible();
  const destination = await armAnnotate(page, canvasId);
  const blocks = await note.locator('.ProseMirror').evaluate((root) =>
    [...root.children].flatMap((child) => {
      const box = child.getBoundingClientRect();
      return box.height > 0
        ? [{ x: box.left, y: box.top, height: box.height }]
        : [];
    }),
  );
  expect(blocks).toHaveLength(9);
  const marks = note.locator('[data-annotation-mark="staged"]');
  for (const [index, block] of blocks.entries()) {
    await dragBetween(
      page,
      { x: block.x - 8, y: block.y + 3 },
      { x: block.x + 40, y: block.y + block.height - 3 },
    );
    await comment(page, `Comment ${index + 1}`);
    expect(await staged(page, destination.threadId)).toHaveLength(index + 1);
    await expect(marks, `block ${index + 1}`).toHaveCount(index + 1);
  }
  const lines = note.locator('[data-annotation-line]');
  await expect(lines).toHaveCount(0);

  // All of one cell is not all of its row: its text is marked, not the row.
  const cell = await charsBox(
    note.locator('.ProseMirror td', { hasText: 'alpha' }),
    0,
    5,
  );
  await dragBetween(page, cell.start, cell.end);
  await comment(page, 'This cell');
  expect((await staged(page, destination.threadId)).at(-1)?.quote).toBe(
    'alpha',
  );
  await expect(lines).toHaveCount(1);
});
