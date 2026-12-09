// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { expect, test } from '@playwright/test';

import { openNewCanvas, personEdits } from './helpers';

import type * as ArtifactModule from '../src/api/artifact';
import type * as QuestionModule from '../src/components/Nodes/question/questionCompose';
import type * as CanvasModule from '../src/store/canvasStore';
import type * as ChatModule from '../src/store/chatStore';
import type * as ToolModule from '../src/store/toolStore';

const NOTE_ID = 'node-annotate-nearby-note';

test('a rectangle that starts beside a picture in a Note still points at the picture', async ({
  page,
}) => {
  await openNewCanvas(page);
  await page.keyboard.press('Escape');
  const canvasId = page.url().split('/canvas/')[1]?.split(/[?#]/)[0];
  if (!canvasId) throw new Error('Missing Space');

  // A small picture, so the line it sits on has blank space beside it.
  const src = await page.evaluate(async (id) => {
    const artifactPath = '/src/api/artifact.ts';
    const { uploadImage } = (await import(
      artifactPath
    )) as typeof ArtifactModule;
    const canvas = document.createElement('canvas');
    canvas.width = 120;
    canvas.height = 80;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Missing 2D context');
    context.fillStyle = '#3b6fd4';
    context.fillRect(0, 0, 120, 80);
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
                content: `Before the picture.\n\n![](${src})\n\nAfter the picture.`,
              },
              position: { x: 80, y: 80 },
              size: { width: 520, height: 'auto' },
            },
          ],
        },
      ]),
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
  const note = page.locator(`.react-flow__node[data-id="${NOTE_ID}"]`);
  const picture = note.locator('.ProseMirror img[src]');
  await expect(picture).toBeVisible();
  await expect(picture).toHaveJSProperty('complete', true);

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
      placementPoint: { x: 80, y: 600 },
      binding: { kind: 'internal' },
      mode: 'ask',
      label: 'Reviewer',
    });
    await awaitQuestionCreation(id, created.nodeId);
    useToolStore.getState().chooseCanvasTool('annotate', false);
    return created;
  }, canvasId);
  await expect(page.locator('[data-canvas-root]')).toHaveClass(
    /canvas-annotate/,
  );

  // Press on the blank part of the picture's line, to its right, and drag
  // left across the picture.
  const box = await picture.boundingBox();
  const noteBox = await note.boundingBox();
  if (!box || !noteBox) throw new Error('Missing boxes');
  const blankX = Math.min(
    box.x + box.width + 80,
    noteBox.x + noteBox.width - 20,
  );
  expect(blankX).toBeGreaterThan(box.x + box.width + 10);
  const y = box.y + box.height / 2;
  await page.mouse.move(blankX, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.4, y + box.height * 0.2, {
    steps: 6,
  });
  await page.mouse.up();

  const input = page.getByRole('textbox', { name: 'Comment', exact: true });
  await expect(input).toBeFocused();
  await input.fill('What is this?');
  await input.press('Enter');
  await expect(input).toHaveCount(0);

  const staged = await page.evaluate(async (id) => {
    const chatPath = '/src/store/chatStore.ts';
    const { useChatStore } = (await import(chatPath)) as typeof ChatModule;
    return (
      useChatStore.getState().threadsById[id]?.pendingQuotedComments ?? []
    ).map(({ source }) => source);
  }, destination.threadId);
  expect(staged).toHaveLength(1);
  const source = staged[0];
  expect(source).toMatchObject({ kind: 'image', nodeId: NOTE_ID, src });
  if (source?.kind !== 'image') throw new Error('Expected an image source');
  // Only the part of the rectangle on the picture counts: from its left 40%
  // of the way across, to its right edge.
  expect(source.region?.x).toBeCloseTo(0.4, 1);
  expect(source.region?.width).toBeCloseTo(0.6, 1);
});
