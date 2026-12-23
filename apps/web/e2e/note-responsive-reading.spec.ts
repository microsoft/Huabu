// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { expect, test, type Page } from '@playwright/test';

import {
  openNewCanvas,
  personEdits,
  readViewportTransform,
  scaleOf,
  themeForegroundHex,
} from './helpers';

test.use({ hasTouch: false, isMobile: false });

async function mountNote(page: Page, content: string) {
  await openNewCanvas(page);
  await page.keyboard.press('Escape');
  const canvasId = page.url().split('/canvas/')[1]?.split(/[?#]/)[0];
  const response = await page.request.post(`/api/canvas/${canvasId}/execute`, {
    data: {
      edits: personEdits([
        {
          type: 'CREATE_NODES',
          nodes: [
            {
              id: 'node-reader',
              nodeType: 'note',
              data: { content, label: 'Reader' },
              position: { x: 90, y: 80 },
              size: { width: 560, height: 560 },
            },
          ],
        },
      ]),
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return page.locator('.react-flow__node[data-id="node-reader"]');
}

test('pan dismisses the selection action; leaving the viewport discards only the local draft', async ({
  page,
}) => {
  const card = await mountNote(page, 'Select this passage.');
  const paragraph = card.locator('.ProseMirror p');
  await paragraph.waitFor();
  await card.click({ position: { x: 30, y: 20 } });
  const pan = (x: number) =>
    page.evaluate(async (x) => {
      const path = '/src/store/canvasStore.ts';
      const { default: canvas } = await import(path);
      await canvas.getState().rfInstance.setViewport({ x, y: 20, zoom: 1 });
    }, x);
  const action = page.getByRole('button', { name: 'Comment on selection' });
  const select = async () => {
    const box = await paragraph.boundingBox();
    if (!box) throw new Error('Missing paragraph');
    await page.mouse.move(box.x + 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + 80, box.y + box.height / 2, { steps: 6 });
    await page.mouse.up();
    await expect(action).toBeVisible();
  };
  await select();
  await pan(50);
  await expect(action).toHaveCount(0);
  await page.evaluate(() => document.getSelection()?.removeAllRanges());
  await select();
  await action.click();
  const draft = page.getByRole('textbox', { name: 'Comment', exact: true });
  await draft.fill('Not added yet');
  await pan(75);
  await expect(draft).toHaveValue('Not added yet');
  await pan(-5000);
  await expect(draft).toHaveCount(0);
  await pan(50);
  await expect(paragraph).toBeVisible();
  await expect(draft).toHaveCount(0);
});

test('mixed-case Mermaid fences redraw in place when the theme changes', async ({
  page,
}) => {
  const card = await mountNote(page, '```Mermaid\nflowchart LR\n A --> B\n```');
  const image = card.locator('.ProseMirror img');
  await expect(image).toBeVisible();
  const original = await image.getAttribute('src');
  await page.evaluate(() => document.documentElement.classList.toggle('dark'));
  const foreground = await themeForegroundHex(page);
  await expect
    .poll(async () =>
      decodeURIComponent((await image.getAttribute('src')) ?? ''),
    )
    .toContain(foreground);
  expect(await image.getAttribute('src')).not.toBe(original);
});

test('read-only Milkdown keeps the document, selection and geometry across scroll and zoom', async ({
  page,
}) => {
  const images: string[] = [];
  await page.route('**/artifact/*.svg', (route) => {
    images.push(route.request().url().split('/').pop() ?? '');
    return route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="60" height="30"/>',
    });
  });
  const content = [
    '# Original',
    '## Heading',
    'Select this passage.',
    '> Quoted words',
    '- outer\n  - inner',
    '| Item | Qty |\n| --- | --- |\n| Apple | 2 |',
    '```js\n  let x = 1;\n\n  x++;\n```',
    '![First](near.svg)',
    'After picture',
    ...Array.from({ length: 1500 }, (_, i) => `Paragraph ${i}`),
    '![Last](far.svg)',
    'End of document',
  ].join('\n\n');
  const card = await mountNote(page, content);
  const viewport = card.locator('[data-note-content-viewport]');
  const reader = viewport.locator('.ProseMirror');
  const geometry = () =>
    card.evaluate((el) => [
      el.clientWidth,
      el.clientHeight,
      (el as HTMLElement).style.transform,
    ]);
  await expect(reader.locator('blockquote')).toHaveText('Quoted words');
  await expect(reader.locator('ul ul li')).toHaveText('inner');
  await expect(reader.locator('tbody td').first()).toHaveText('Apple');
  await expect(reader.locator('.cm-line')).toHaveText([
    '  let x = 1;',
    '',
    '  x++;',
  ]);
  await expect(reader.locator('img[src]').first()).toHaveAttribute(
    'alt',
    'First',
  );
  await expect(viewport.locator('.note-preview-loading')).toBeHidden();
  await expect.poll(() => images.includes('near.svg')).toBe(true);
  const initial = await geometry();
  const original = await reader.elementHandle();
  await expect(reader).toHaveAttribute('contenteditable', 'false');
  await expect(
    card.locator(
      '.ProseMirror[contenteditable=true],.semantic-lod-placeholder',
    ),
  ).toHaveCount(0);
  await card.click({ position: { x: 30, y: 20 } });
  await expect(viewport).toHaveAttribute('data-note-scroll-enabled', 'true');
  const paragraph = reader.getByText('Select this passage.');
  const rect = await paragraph.evaluate((el) => {
    const range = document.createRange();
    if (!el.firstChild) throw new Error('Missing passage');
    range.setStart(el.firstChild, 7);
    range.setEnd(el.firstChild, 11);
    return range.getBoundingClientRect().toJSON();
  });
  await page.mouse.move(rect.left + 1, rect.top + rect.height / 2);
  await page.mouse.down();
  await page.mouse.move(rect.right - 1, rect.top + rect.height / 2, {
    steps: 6,
  });
  await page.mouse.up();
  await expect(
    page.getByRole('button', { name: 'Comment on selection' }),
  ).toBeVisible();
  await viewport.evaluate((el) => {
    el.scrollTop = 18000;
  });
  await expect
    .poll(() => viewport.evaluate((el) => el.scrollTop))
    .toBeGreaterThan(17000);
  await expect(reader.locator('h1')).not.toBeInViewport();
  expect(await page.evaluate(() => document.getSelection()?.toString())).toBe(
    'this',
  );
  for (const key of ['Backspace', 'Delete']) {
    await page.keyboard.press(key);
    await expect(card).toBeAttached();
  }
  await viewport.evaluate((el) => {
    el.scrollTop = 0;
  });
  await expect(reader.locator('h1')).toBeVisible();
  await page.getByRole('button', { name: 'Comment on selection' }).click();
  const comment = page.getByRole('textbox', { name: 'Comment', exact: true });
  await expect(comment).toBeVisible();
  await comment.fill('Review this passage');
  await page.keyboard.press('Escape');
  await expect(comment).toHaveCount(0);
  await page.evaluate(() => document.getSelection()?.removeAllRanges());
  await viewport.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await expect(reader.getByText('End of document')).toBeVisible();
  await expect.poll(() => images.includes('far.svg')).toBe(true);
  await viewport.evaluate((el) => {
    el.scrollTop = 0;
  });
  await expect(reader.locator('h1')).toBeVisible();
  await page
    .getByRole('button', { name: /Canvas zoom .*Open zoom menu/ })
    .click();
  const input = page.locator('input[name="canvasZoom"]');
  await input.fill('40');
  await input.press('Enter');
  await expect
    .poll(async () => scaleOf(await readViewportTransform(page)))
    .toBeCloseTo(0.4);
  const sizes = await reader
    .locator('h1,h2,p')
    .evaluateAll((els) =>
      els
        .slice(0, 3)
        .map((el) => parseFloat(getComputedStyle(el).fontSize) * 0.4),
    );
  expect(sizes).toEqual([14, 13, 12]);
  await page
    .locator('.react-flow__pane')
    .click({ position: { x: 200, y: 200 } });
  await expect(viewport).toHaveAttribute('data-note-scroll-enabled', 'false');
  expect(await original?.evaluate((el) => el.isConnected)).toBe(true);
  await expect(reader.locator('h1')).toHaveText('Original');
  expect(await geometry()).toEqual(initial);
  const title = await reader.locator('h1').boundingBox();
  if (!title) throw new Error('Missing title');
  await page.mouse.dblclick(title.x + 8, title.y + title.height / 2);
  const editor = page.locator(
    '.milkdown-note-preview .ProseMirror[contenteditable=true]',
  );
  await expect(editor).toBeVisible();
  await editor.locator('h1').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' edited');
  await expect(editor.locator('h1')).toContainText('edited');
});
