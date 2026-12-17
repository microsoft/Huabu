// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { expect, test } from '@playwright/test';

import { openNewCanvas, personEdits } from './helpers';

import type * as CanvasModule from '../src/store/canvasStore';
import type * as PreviewActions from '../src/store/previewWorkspace/actions';

test.use({ hasTouch: false });

const note = (
  id: string,
  label: string,
  content: string,
  x: number,
  y: number,
) => ({ id, nodeType: 'note', data: { label, content }, position: { x, y } });

test('typing @ in a Note finds a node of the Space and links to it', async ({
  page,
}, testInfo) => {
  await openNewCanvas(page);
  await page.keyboard.press('Escape');
  const canvasId = page.url().split('/canvas/')[1]?.split(/[?#]/)[0];
  if (!canvasId) throw new Error('Missing Space');
  const response = await page.request.post(`/api/canvas/${canvasId}/execute`, {
    data: {
      edits: personEdits([
        {
          type: 'CREATE_NODES',
          nodes: [
            note('node-mention-source', 'Meeting notes', 'Follow up', 100, 100),
            note(
              'node-mention-research',
              'Research plan',
              'Interviews',
              500,
              100,
            ),
            note(
              'node-mention-budget',
              'Budget',
              'Quarterly forecast',
              100,
              400,
            ),
            note('node-mention-study', '研究记录', '访谈摘要', 500, 400),
          ],
        },
      ]),
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
  await expect(page.locator('.react-flow__node-note')).toHaveCount(4);
  await page.evaluate(async () => {
    const previewPath = '/src/store/previewWorkspace/actions.ts';
    const { openPreviewNode } = (await import(
      previewPath
    )) as typeof PreviewActions;
    openPreviewNode('node-mention-source', { transient: false });
  });

  const editor = page.locator('.milkdown-note-preview .ProseMirror');
  await expect(editor).toHaveAttribute('contenteditable', 'true');
  const menu = page.locator('[data-node-mention-menu]');
  const options = menu.getByRole('option');
  await editor.click();
  await page.keyboard.press('ControlOrMeta+End');

  // An address is not a mention.
  await page.keyboard.type(' mail a@b');
  await expect(menu).toHaveCount(0);

  // The other nodes of the Space are offered; the Note itself is not.
  await page.keyboard.type(' @');
  await expect(options).toHaveText([/Research plan/, /Budget/, /研究记录/]);
  await page.screenshot({ path: testInfo.outputPath('mention-list.png') });

  // Body text is searched after titles.
  await page.keyboard.type('fore');
  await expect(options).toHaveText([/Budget/]);
  await page.screenshot({ path: testInfo.outputPath('mention-search.png') });

  // Nothing to pick: Escape closes the list and leaves the Note open.
  await page.keyboard.type('zz');
  await expect(menu.getByRole('status')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(editor).toBeVisible();
  for (let i = 0; i < 8; i++) await page.keyboard.press('Backspace');

  // Unconfirmed IME text is not a query, and its Enter is not a pick.
  await page.keyboard.type(' @');
  await expect(options).toHaveCount(3);
  const client = await page.context().newCDPSession(page);
  await client.send('Input.imeSetComposition', {
    text: 'yanjiu',
    selectionStart: 6,
    selectionEnd: 6,
  });
  await expect(options).toHaveCount(3);
  await client.send('Input.insertText', { text: '研究' });
  await expect(options).toHaveText([/研究记录/]);
  for (let i = 0; i < 3; i++) await page.keyboard.press('Backspace');
  await expect(menu).toHaveCount(0);

  // Arrow keys choose, Enter inserts the link an agent would write.
  // A choice made in one list does not carry into the next.
  await page.keyboard.type('@');
  await page.keyboard.press('ArrowDown');
  await expect(options.nth(1)).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Backspace');
  await page.keyboard.type('@');
  await expect(options.first()).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.type('res');
  await expect(options).toHaveText([/Research plan/]);
  await expect(editor).toHaveAttribute(
    'aria-activedescendant',
    (await options.first().getAttribute('id')) ?? '',
  );
  await page.keyboard.press('Enter');
  await expect(menu).toHaveCount(0);
  const link = editor.locator('a[href="#node-mention-research"]');
  await expect(link).toHaveText('Research plan');
  const savedContent = () =>
    page.evaluate(async () => {
      const canvasPath = '/src/store/canvasStore.ts';
      const { default: canvas } = (await import(
        canvasPath
      )) as typeof CanvasModule;
      return canvas
        .getState()
        .nodes.find((node) => node.id === 'node-mention-source')?.data.content;
    });
  await expect
    .poll(savedContent)
    .toBe('Follow up mail a@b [Research plan](#node-mention-research)');
  await page.keyboard.type('then');
  await expect
    .poll(savedContent)
    .toBe('Follow up mail a@b [Research plan](#node-mention-research) then');
  await page.screenshot({ path: testInfo.outputPath('mention-inserted.png') });

  // A click picks as well, without taking the caret out of the Note.
  await page.keyboard.type(' @bud');
  await options.first().click();
  await expect(editor.locator('a[href="#node-mention-budget"]')).toHaveText(
    'Budget',
  );
  await expect(editor).toBeFocused();

  // Following the link locates the node on the Canvas.
  await link.click();
  await expect(
    page.locator('.react-flow__node[data-id="node-mention-research"]'),
  ).toHaveClass(/selected/);
  await page.mouse.move(0, 0);
  await page.screenshot({ path: testInfo.outputPath('mention-followed.png') });
});
