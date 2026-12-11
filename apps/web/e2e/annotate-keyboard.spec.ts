// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { expect, test } from '@playwright/test';

import { openNewCanvas, personEdits } from './helpers';

import type * as QuestionModule from '../src/components/Nodes/question/questionCompose';
import type * as CanvasModule from '../src/store/canvasStore';
import type * as ToolModule from '../src/store/toolStore';
import type { Page } from '@playwright/test';

const NOTE_ID = 'node-annotate-keys-note';

const viewport = (page: Page) =>
  page.evaluate(
    () =>
      (document.querySelector('.react-flow__viewport') as HTMLElement)?.style
        .transform ?? '',
  );

async function setup(page: Page) {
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
            {
              id: NOTE_ID,
              nodeType: 'note',
              data: {
                label: 'Plan',
                content: '# Plan\n\nFirst paragraph.\n\nSecond paragraph.',
              },
              position: { x: 80, y: 80 },
              size: { width: 360, height: 'auto' },
            },
          ],
        },
      ]),
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
  const note = page.locator(`.react-flow__node[data-id="${NOTE_ID}"]`);
  await expect(note.locator('.ProseMirror p').first()).toBeVisible();
  return { canvasId, note };
}

const chooseAnnotate = (page: Page) =>
  page.evaluate(async () => {
    const toolPath = '/src/store/toolStore.ts';
    const { useToolStore } = (await import(toolPath)) as typeof ToolModule;
    useToolStore.getState().setInputModePreference('mouse');
    useToolStore.getState().chooseCanvasTool('annotate', false);
  });

test('Ctrl+= zooms the Canvas after pointing with Annotate', async ({
  page,
}) => {
  await setup(page);
  await chooseAnnotate(page);
  await page.mouse.click(900, 650);
  const before = await viewport(page);
  await page.keyboard.press('Control+=');
  await expect.poll(() => viewport(page)).not.toBe(before);
});

test('Delete and Undo from the comment form controls do not reach the Canvas', async ({
  page,
}) => {
  const { canvasId, note } = await setup(page);
  await page.evaluate(async (id) => {
    const canvasPath = '/src/store/canvasStore.ts';
    const questionPath = '/src/components/Nodes/question/questionCompose.ts';
    const { default: canvas, awaitQuestionCreation } = (await import(
      canvasPath
    )) as typeof CanvasModule;
    const { createQuestionNode } = (await import(
      questionPath
    )) as typeof QuestionModule;
    const created = createQuestionNode({
      canvasId: id,
      addNode: canvas.getState().addNode,
      placementPoint: { x: 80, y: 520 },
      binding: { kind: 'internal' },
      mode: 'ask',
      label: 'Reviewer',
    });
    await awaitQuestionCreation(id, created.nodeId);
  }, canvasId);
  await chooseAnnotate(page);

  const paragraph = note.locator('.ProseMirror p').nth(1);
  const box = await paragraph.boundingBox();
  if (!box) throw new Error('Missing paragraph box');
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(note).toHaveClass(/selected/);
  await page.mouse.move(box.x + 6, box.y + 2);
  await page.mouse.down();
  await page.mouse.move(box.x + 60, box.y + box.height - 2, { steps: 4 });
  await page.mouse.up();
  const input = page.getByRole('textbox', { name: 'Comment', exact: true });
  await expect(input).toBeFocused();

  const nodeCount = () =>
    page.evaluate(async () => {
      const canvasPath = '/src/store/canvasStore.ts';
      const { default: canvas } = (await import(
        canvasPath
      )) as typeof CanvasModule;
      return canvas.getState().nodes.length;
    });
  const before = await nodeCount();

  // The text field keeps its own keys: Undo there is the field's, not the
  // Canvas's.
  await input.fill('hello');
  await page.keyboard.press('Control+z');
  expect(await nodeCount()).toBe(before);

  await page
    .locator('[data-shortcut-scope="form-controls"] button')
    .first()
    .focus();
  for (const key of [
    'Delete',
    'Backspace',
    'Control+z',
    'Meta+z',
    'Control+Shift+z',
    'Meta+Shift+z',
  ]) {
    await page.keyboard.press(key);
    // Checked after every key: an Undo that leaked and a Redo that restored
    // the node would otherwise cancel out in a final-state assertion.
    await page.waitForTimeout(150);
    await expect(note).toHaveCount(1);
    expect(await nodeCount()).toBe(before);
    await page
      .locator('[data-shortcut-scope="form-controls"] button')
      .first()
      .focus();
  }
  await expect(note).toHaveCount(1);
  expect(await nodeCount()).toBe(before);
});
