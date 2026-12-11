// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { expect, test } from '@playwright/test';

import { openNewCanvas, personEdits } from './helpers';

import type * as ArtifactModule from '../src/api/artifact';
import type * as QuestionModule from '../src/components/Nodes/question/questionCompose';
import type * as CanvasModule from '../src/store/canvasStore';
import type * as ChatModule from '../src/store/chatStore';
import type * as ToolModule from '../src/store/toolStore';
import type { Locator, Page } from '@playwright/test';

const NOTE_ID = 'node-annotate-note';
const IMAGE_ID = 'node-annotate-image';

async function stagedComments(page: Page, threadId: string) {
  return page.evaluate(async (id) => {
    const chatPath = '/src/store/chatStore.ts';
    const { useChatStore } = (await import(chatPath)) as typeof ChatModule;
    return (
      useChatStore.getState().threadsById[id]?.pendingQuotedComments ?? []
    ).map(({ quote, comment, source }) => ({ quote, comment, source }));
  }, threadId);
}

/** Note text takes no pointer events itself; press where it is painted. */
async function clickCentre(page: Page, target: Locator) {
  const box = await target.boundingBox();
  if (!box) throw new Error('Missing target box');
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
}

async function confirmComment(page: Page, text: string) {
  const input = page.getByRole('textbox', { name: 'Comment', exact: true });
  await expect(input).toBeFocused();
  await input.fill(text);
  await input.press('Enter');
  await expect(input).toHaveCount(0);
}

test('Annotate points at Note blocks and an image region, staging both without selecting', async ({
  page,
}, testInfo) => {
  await openNewCanvas(page);
  await page.keyboard.press('Escape');
  const canvasId = page.url().split('/canvas/')[1]?.split(/[?#]/)[0];
  if (!canvasId) throw new Error('Missing Space');

  // A real same-origin bitmap, so the region visuals can be drawn from it.
  const src = await page.evaluate(async (id) => {
    const artifactPath = '/src/api/artifact.ts';
    const { uploadImage } = (await import(
      artifactPath
    )) as typeof ArtifactModule;
    const canvas = document.createElement('canvas');
    canvas.width = 400;
    canvas.height = 200;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Missing 2D context');
    context.fillStyle = '#f2efe6';
    context.fillRect(0, 0, 400, 200);
    context.fillStyle = '#3b6fd4';
    context.fillRect(40, 40, 120, 120);
    context.fillStyle = '#d4703b';
    context.fillRect(240, 40, 120, 120);
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/png'),
    );
    if (!blob) throw new Error('Missing PNG');
    return uploadImage(
      new File([blob], 'mockup.png', { type: 'image/png' }),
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
                content:
                  '# Plan\n\nFirst paragraph.\n\nSecond paragraph.\n\nThird paragraph.\n\n- Item one\n- Item two',
              },
              position: { x: 80, y: 80 },
              size: { width: 360, height: 'auto' },
            },
            {
              id: IMAGE_ID,
              nodeType: 'image',
              data: { label: 'Mockup', src },
              position: { x: 500, y: 80 },
              size: { width: 400, height: 200 },
            },
          ],
        },
      ]),
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
  const note = page.locator(`.react-flow__node[data-id="${NOTE_ID}"]`);
  const image = page.locator(`.react-flow__node[data-id="${IMAGE_ID}"]`);
  await expect(note.locator('.ProseMirror p').first()).toBeVisible();
  await expect(image.locator('img')).toHaveJSProperty('complete', true);

  const destination = await page.evaluate(async (id) => {
    const canvasPath = '/src/store/canvasStore.ts';
    const questionPath = '/src/components/Nodes/question/questionCompose.ts';
    const toolPath = '/src/store/toolStore.ts';
    const { default: canvas, awaitQuestionCreation } = (await import(
      canvasPath
    )) as typeof CanvasModule;
    const { createQuestionNode } = (await import(
      questionPath
    )) as typeof QuestionModule;
    const { useToolStore } = (await import(toolPath)) as typeof ToolModule;
    useToolStore.getState().setInputModePreference('mouse');
    const created = createQuestionNode({
      canvasId: id,
      addNode: canvas.getState().addNode,
      placementPoint: { x: 80, y: 520 },
      binding: { kind: 'internal' },
      mode: 'ask',
      label: 'Reviewer',
    });
    await awaitQuestionCreation(id, created.nodeId);
    return created;
  }, canvasId);

  await page.evaluate(async () => {
    const toolPath = '/src/store/toolStore.ts';
    const { useToolStore } = (await import(toolPath)) as typeof ToolModule;
    useToolStore.getState().chooseCanvasTool('annotate', false);
  });
  await expect(page.locator('[data-canvas-root]')).toHaveClass(
    /canvas-annotate/,
  );

  // A click on a Note selects it, so it can be scrolled; it quotes nothing.
  await expect(note).not.toHaveClass(/selected/);
  await clickCentre(page, note.locator('.ProseMirror p').nth(1));
  await expect(note).toHaveClass(/selected/);
  await expect(
    page.getByRole('textbox', { name: 'Comment', exact: true }),
  ).toHaveCount(0);
  await expect(note.locator('[data-annotation-mark]')).toHaveCount(0);

  // A rectangle begun in the margin and drawn into one paragraph quotes that
  // paragraph. (Begun on its text it would pick a passage of it instead.)
  const second = await note.locator('.ProseMirror p').nth(1).boundingBox();
  if (!second) throw new Error('Missing paragraph box');
  await page.mouse.move(second.x - 8, second.y + 2);
  await page.mouse.down();
  await page.mouse.move(second.x + 60, second.y + second.height - 2, {
    steps: 4,
  });
  await page.mouse.up();
  await expect(note.locator('[data-annotation-mark="pending"]')).toBeVisible();
  await confirmComment(page, 'Why this order?');
  await expect
    .poll(() => stagedComments(page, destination.threadId))
    .toMatchObject([
      {
        quote: 'Second paragraph.',
        comment: 'Why this order?',
        source: { kind: 'note', nodeId: NOTE_ID },
      },
    ]);
  await expect(note.locator('[data-annotation-mark="staged"]')).toHaveCount(1);
  await expect(note).toHaveClass(/selected/);

  // Drag a rectangle over the right half of the image.
  const box = await image.locator('img').boundingBox();
  if (!box) throw new Error('Missing image box');
  await page.mouse.move(box.x + box.width * 0.55, box.y + box.height * 0.1);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.95, box.y + box.height * 0.9, {
    steps: 6,
  });
  await expect(page.locator('[data-annotate-preview]')).toBeVisible();
  await page.mouse.up();
  await expect(page.locator('[data-annotate-preview]')).toHaveCount(0);
  await confirmComment(page, 'Make this one blue too');

  await expect
    .poll(async () => (await stagedComments(page, destination.threadId)).length)
    .toBe(2);
  const [, imageComment] = await stagedComments(page, destination.threadId);
  expect(imageComment).toMatchObject({
    quote: 'Mockup',
    comment: 'Make this one blue too',
    source: { kind: 'image', nodeId: IMAGE_ID, src },
  });
  const source = imageComment.source as {
    region: { x: number; y: number; width: number; height: number };
  };
  expect(source.region.x).toBeCloseTo(0.55, 1);
  expect(source.region.width).toBeCloseTo(0.4, 1);
  // The region is coordinates alone; the Agent is shown one image of the node.
  expect(source).not.toHaveProperty('crop');
  await expect(image.locator('[data-annotation-mark="staged"]')).toHaveCount(1);

  // Nothing was selected, deselected or moved along the way.
  await expect(note).toHaveClass(/selected/);
  await expect(image).not.toHaveClass(/selected/);
  await page.screenshot({ path: testInfo.outputPath('annotated.png') });

  // A press on empty Canvas keeps the selection too.
  await page.mouse.click(box.x + box.width / 4, box.y + box.height + 200);
  await expect(note).toHaveClass(/selected/);

  // A rectangle across two list items and the paragraph above quotes all three.
  const third = await note.locator('.ProseMirror p').nth(2).boundingBox();
  const lastItem = await note.locator('.ProseMirror li').last().boundingBox();
  if (!third || !lastItem) throw new Error('Missing Note blocks');
  await page.mouse.move(third.x + 4, third.y + third.height / 2);
  await page.mouse.down();
  await page.mouse.move(
    lastItem.x + lastItem.width / 2,
    lastItem.y + lastItem.height / 2,
    { steps: 6 },
  );
  await page.mouse.up();
  await confirmComment(page, 'Merge these');
  await expect
    .poll(async () => (await stagedComments(page, destination.threadId))[2])
    .toMatchObject({
      quote: 'Third paragraph.\n\nItem one\n\nItem two',
      source: { kind: 'note', nodeId: NOTE_ID },
    });

  // Staging does not open the conversation; its notice offers the input.
  await page
    .getByRole('button', { name: 'View input', exact: true })
    .first()
    .click();
  const cards = page.locator('[data-quoted-comment]');
  await expect(cards).toHaveCount(3);
  // A card shows the selected content and the comment, not the node's name.
  await expect(cards.nth(0).locator('blockquote button')).toHaveText(
    'Second paragraph.',
  );
  await expect(cards.nth(1).locator('[data-quoted-region]')).toBeVisible();
  await expect(cards.nth(0)).not.toContainText('Plan');
  // Cards carry no numbers. Pointing at one strengthens its own mark on
  // the Canvas and no other.
  await cards.nth(1).dispatchEvent('pointerover');
  await expect(
    image.locator('[data-annotation-mark][data-annotation-highlighted]'),
  ).toHaveCount(1);
  await expect(
    note.locator('[data-annotation-mark][data-annotation-highlighted]'),
  ).toHaveCount(0);
  await cards.nth(1).dispatchEvent('pointerout');
  await expect(
    page.locator('[data-annotation-mark][data-annotation-highlighted]'),
  ).toHaveCount(0);

  // Evidence for the card styling: the first card hovered on its source.
  await cards.nth(0).locator('blockquote button').hover();
  // Let the hover colors settle before the picture is taken.
  await page.waitForTimeout(250);
  const composer = await cards.nth(0).locator('xpath=..').boundingBox();
  if (composer) {
    await page.screenshot({
      path: testInfo.outputPath('cards-hover.png'),
      clip: {
        x: composer.x - 8,
        y: composer.y - 8,
        width: composer.width + 16,
        height: composer.height + 16,
      },
    });
  }

  // Removing a card removes its mark and leaves the others.
  await cards.nth(0).hover();
  await cards
    .nth(0)
    .getByRole('button', { name: 'Remove quoted comment' })
    .click();
  await expect(cards).toHaveCount(2);
  await expect(image.locator('[data-annotation-mark="staged"]')).toHaveCount(1);
  await expect(note.locator('[data-annotation-mark="staged"]')).toHaveCount(1);
  await page.screenshot({ path: testInfo.outputPath('annotated-after.png') });

  // Deleting the conversation takes its unsent comments' marks with it.
  await page.evaluate(async (nodeId) => {
    const canvasPath = '/src/store/canvasStore.ts';
    const { default: canvas } = (await import(
      canvasPath
    )) as typeof CanvasModule;
    canvas.getState().deleteNodes([nodeId]);
  }, destination.nodeId);
  await expect(page.locator('[data-annotation-mark]')).toHaveCount(0);

  // Escape on the Canvas leaves the tool.
  await page.locator('[data-canvas-root]').focus();
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-canvas-root]')).not.toHaveClass(
    /canvas-annotate/,
  );
  await expect(note).toHaveClass(/selected/);
});
