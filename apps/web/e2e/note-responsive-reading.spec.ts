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

test('a Note becomes a Frame with the same Markdown and editable introduction after reload', async ({
  page,
}) => {
  const card = await mountNote(page, '# Reader\n\nKeep **this passage**.');
  await card.click();
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Expand into frame' }).click();
  await expect(card.locator('[data-frame-intro] strong')).toHaveText(
    'this passage',
  );
  const canvasId = page.url().split('/canvas/')[1]?.split(/[?#]/)[0];
  const stored = async () => {
    const response = await page.request.get(`/api/canvas/${canvasId}`);
    expect(response.ok()).toBe(true);
    return (await response.json()).state.nodes[0];
  };
  await expect.poll(stored).toMatchObject({
    id: 'node-reader',
    type: 'frame',
    data: { content: '# Reader\n\nKeep **this passage**.', sizing: 'hug' },
  });
  await page.reload();
  await card.click();
  const toolbar = page.locator('.node-floating-toolbar');
  const notes = toolbar.getByRole('button', { name: 'Notes', exact: true });
  await expect(notes).toBeVisible();
  const actions = toolbar.getByRole('button', {
    name: /^(Layout|Notes|More)$/,
  });
  await expect(actions.nth(0)).toHaveAccessibleName('Layout');
  await expect(actions.nth(1)).toHaveAccessibleName('Notes');
  await expect(actions.nth(2)).toHaveAccessibleName('More');
  await notes.click();
  const editor = page.locator(
    '.milkdown-note-preview .ProseMirror[contenteditable="true"]',
  );
  await expect(editor.locator('strong')).toHaveText('this passage');
  await editor.fill('New introduction');
  await expect.poll(stored).toMatchObject({
    id: 'node-reader',
    type: 'frame',
    data: { content: '# New introduction' },
  });
  await page.reload();
  await expect(card.locator('[data-frame-intro]')).toHaveText(
    'New introduction',
  );
  await card.click();
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Unframe' }).click();
  await expect.poll(stored).toMatchObject({
    id: 'node-reader',
    type: 'note',
    data: { content: '# New introduction' },
  });
  await page.reload();
  await expect(card.locator('.ProseMirror')).toHaveText('New introduction');
});

test('a first drop hides the introduction without moving the Hug target until release', async ({
  page,
}) => {
  const note = await mountNote(page, 'Incoming note');
  const canvasId = page.url().split('/canvas/')[1]?.split(/[?#]/)[0];
  const response = await page.request.post(`/api/canvas/${canvasId}/execute`, {
    data: {
      edits: personEdits([
        {
          type: 'CREATE_NODES',
          nodes: [
            {
              id: 'node-target',
              nodeType: 'frame',
              data: { label: 'Target', content: 'Read this', sizing: 'hug' },
              position: { x: 680, y: 100 },
              size: { width: 360, height: 300 },
            },
          ],
        },
      ]),
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
  const frame = page.locator('.react-flow__node[data-id="node-target"]');
  const intro = frame.locator('[data-frame-intro]');
  await expect(intro).toBeVisible();
  const before = await frame.boundingBox();
  const from = await note.boundingBox();
  if (!before || !from) throw new Error('Missing drag geometry');
  await page.mouse.move(from.x + 80, from.y + 80);
  await page.mouse.down();
  const enter = () =>
    page.mouse.move(before.x + 90, before.y + 110, { steps: 12 });
  await enter();
  await expect(intro).toBeHidden();
  expect(await frame.boundingBox()).toEqual(before);
  await page.mouse.move(from.x + 80, from.y + 80, { steps: 12 });
  await expect(intro).toBeVisible();
  await enter();
  await expect(intro).toBeHidden();
  await page.mouse.up();
  await expect
    .poll(async () => (await frame.boundingBox())?.width)
    .toBeGreaterThan(before.width);
  await expect(intro).toBeHidden();
});

test('dragging text moves the Note before and after selection', async ({
  page,
}) => {
  const card = await mountNote(page, 'Select this passage.');
  const paragraph = card.locator('.ProseMirror p');
  await paragraph.waitFor();
  for (const selected of [false, true]) {
    if (selected) await card.click({ position: { x: 30, y: 20 } });
    else await page.mouse.click(20, 300);
    await expect(card.locator('[data-note-content-viewport]')).toHaveAttribute(
      'data-note-scroll-enabled',
      String(selected),
    );
    const before = await card.boundingBox();
    const box = await paragraph.boundingBox();
    if (!box || !before) throw new Error('Missing paragraph or card');
    await page.mouse.move(box.x + 10, box.y + box.height / 2);
    await page.mouse.down();
    // React Flow starts tracking displacement after the drag threshold.
    await page.mouse.move(box.x + 22, box.y + box.height / 2);
    await page.mouse.move(box.x + 92, box.y + box.height / 2, { steps: 6 });
    await page.mouse.up();
    await expect
      .poll(async () => (await card.boundingBox())?.x)
      .toBeCloseTo(before.x + 70, 0);
    expect(await page.evaluate(() => document.getSelection()?.toString())).toBe(
      '',
    );
    await expect(
      page.getByRole('button', { name: 'Comment on selection' }),
    ).toHaveCount(0);
  }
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

test('read-only Milkdown keeps the document and geometry across scroll and zoom', async ({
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
  await viewport.evaluate((el) => {
    el.scrollTop = 18000;
  });
  await expect
    .poll(() => viewport.evaluate((el) => el.scrollTop))
    .toBeGreaterThan(17000);
  await expect(reader.locator('h1')).not.toBeInViewport();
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
