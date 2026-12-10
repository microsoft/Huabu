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
  await page.setViewportSize({ width: 1280, height: 900 });
  await openNewCanvas(page);
  await page.keyboard.press('Escape');
  const canvasId = page.url().split('/canvas/')[1]?.split(/[?#]/)[0];
  if (!canvasId) throw new Error('Missing Space');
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
  const response = await page.request.post(`/api/canvas/${canvasId}/execute`, {
    data: {
      edits: personEdits([
        {
          type: 'CREATE_NODES',
          nodes: [
            {
              id: NOTE_ID,
              nodeType: 'note',
              data: {
                label: 'Plan',
                content: `Alpha beta gamma delta epsilon zeta.\n\n![](${picture})\n\nSecond paragraph with more words in it.`,
              },
              position: { x: 80, y: 80 },
              // Tall enough to show the whole document once the picture
              // has loaded: only what is on show can be picked.
              size: { width: 520, height: 420 },
            },
          ],
        },
      ]),
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
  const note = page.locator(`.react-flow__node[data-id="${NOTE_ID}"]`);
  const first = note.locator('.ProseMirror p', { hasText: 'Alpha' });
  const second = note.locator('.ProseMirror p', { hasText: 'Second' });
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

  // The Note marks what each comment quotes.
  await expect(note.locator('[data-annotation-mark="staged"]')).not.toHaveCount(
    0,
  );
});
