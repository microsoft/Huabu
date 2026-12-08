// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { expect, test } from '@playwright/test';

import { openNewCanvas, personEdits } from './helpers';

import type * as CanvasModule from '../src/store/canvasStore';
import type * as PreviewActions from '../src/store/previewWorkspace/actions';
import type * as ToolModule from '../src/store/toolStore';

const NODE_ID = 'node-highlight-source';

test("a Note's comment mark follows its passage when the Note is edited elsewhere", async ({
  page,
}) => {
  await openNewCanvas(page);
  await page.keyboard.press('Escape');
  const canvasId = page.url().split('/canvas/')[1]?.split(/[?#]/)[0];
  if (!canvasId) throw new Error('Missing Space');
  const create = await page.request.post(`/api/canvas/${canvasId}/execute`, {
    data: {
      edits: personEdits([
        {
          type: 'CREATE_NODES',
          nodes: [
            {
              id: NODE_ID,
              nodeType: 'note',
              data: {
                label: 'Source',
                content:
                  'Before **selected passage** after.\n\nSecond paragraph.',
              },
              position: { x: 100, y: 100 },
            },
          ],
        },
      ]),
    },
  });
  expect(create.ok(), await create.text()).toBe(true);
  await expect(page.locator('.react-flow__node-note')).toHaveCount(1);
  await page.evaluate(async (nodeId) => {
    const previewPath = '/src/store/previewWorkspace/actions.ts';
    const toolPath = '/src/store/toolStore.ts';
    const { openPreviewNode } = (await import(
      previewPath
    )) as typeof PreviewActions;
    const { useToolStore } = (await import(toolPath)) as typeof ToolModule;
    useToolStore.getState().setInputModePreference('mouse');
    openPreviewNode(nodeId, { transient: false, focusEditor: false });
  }, NODE_ID);
  const editor = page.locator('.milkdown-note-preview .ProseMirror');
  await expect(editor).toBeVisible();
  const paragraph = editor.locator('p').first();
  await paragraph.click();
  const points = await paragraph.evaluate((element) => {
    const range = document.createRange();
    if (!element.firstChild || !element.lastChild)
      throw new Error('Missing Note text');
    range.setStart(element.firstChild, 0);
    range.collapse(true);
    const start = range.getBoundingClientRect();
    range.setStart(
      element.lastChild,
      element.lastChild.textContent?.length ?? 0,
    );
    range.collapse(true);
    const end = range.getBoundingClientRect();
    return {
      x: start.x,
      y: start.y + start.height / 2,
      endX: end.x,
      endY: end.y + end.height / 2,
    };
  });
  await page.mouse.move(points.x, points.y);
  await page.mouse.down();
  await page.mouse.move(points.endX, points.endY, { steps: 8 });
  await page.mouse.up();
  await page
    .getByRole('button', { name: 'Comment on selection', exact: true })
    .click();
  await expect(
    page.getByRole('textbox', { name: 'Comment', exact: true }),
  ).toBeVisible();

  const marked = () =>
    page.evaluate(() => {
      const highlight = CSS.highlights.get('comment-selection');
      return [...(highlight ?? [])].map((range) =>
        (range as Range).toString().replace(/\s+/g, ' ').trim(),
      );
    });
  expect(await marked()).toEqual(['Before selected passage after.']);

  // Another writer edits the Note: the document is redrawn under the form.
  await page.evaluate(async (nodeId) => {
    const canvasPath = '/src/store/canvasStore.ts';
    const { default: canvas } = (await import(
      canvasPath
    )) as typeof CanvasModule;
    canvas.getState().updateNodeData(nodeId, {
      content:
        'New opening line.\n\nBefore **selected passage** after.\n\nSecond paragraph.',
    });
  }, NODE_ID);
  await expect(editor).toContainText('New opening line.');
  await expect.poll(marked).toEqual(['Before selected passage after.']);
});
