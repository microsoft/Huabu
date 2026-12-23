// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { expect, test } from '@playwright/test';

import { openNewCanvas, personEdits } from './helpers';
import { comment } from './webPageAnnotate';

import type * as ArtifactModule from '../src/api/artifact';
import type * as QuestionModule from '../src/components/Nodes/question/questionCompose';
import type * as CanvasModule from '../src/store/canvasStore';
import type * as ChatModule from '../src/store/chatStore';
import type * as ToolModule from '../src/store/toolStore';

const NOTE_ID = 'node-annotate-picture-note';

test('Annotate points at a region of a picture inside a Note', async ({
  page,
}) => {
  await openNewCanvas(page);
  await page.keyboard.press('Escape');
  const canvasId = page.url().split('/canvas/')[1]?.split(/[?#]/)[0];
  if (!canvasId) throw new Error('Missing Space');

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
                content: `Before the picture.\n\n![](${src})\n\nAfter the picture.`,
              },
              position: { x: 80, y: 80 },
              size: { width: 420, height: 'auto' },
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
      placementPoint: { x: 80, y: 560 },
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

  // A rectangle that begins on the picture is about that picture.
  // An auto Note starts at the policy minimum while its intrinsic height settles.
  await expect(picture).toBeInViewport({ ratio: 0.99 });
  const box = await picture.boundingBox();
  if (!box) throw new Error('Missing picture box');
  await page.mouse.move(box.x + box.width * 0.1, box.y + box.height * 0.2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.8, {
    steps: 6,
  });
  await page.mouse.up();
  await expect(note.locator('[data-annotation-mark="pending"]')).toHaveCount(1);
  await comment(page, 'What is this square?');
  await expect(note.locator('[data-annotation-mark="staged"]')).toHaveCount(1);

  const staged = await page.evaluate(async (id) => {
    const chatPath = '/src/store/chatStore.ts';
    const { useChatStore } = (await import(chatPath)) as typeof ChatModule;
    return (
      useChatStore.getState().threadsById[id]?.pendingQuotedComments ?? []
    ).map(({ comment, source }) => ({ comment, source }));
  }, destination.threadId);
  expect(staged).toHaveLength(1);
  expect(staged[0]?.comment).toBe('What is this square?');
  const source = staged[0]?.source;
  expect(source).toMatchObject({ kind: 'image', nodeId: NOTE_ID, src });
  if (source?.kind !== 'image') throw new Error('Expected an image source');
  expect(source.region?.x).toBeCloseTo(0.1, 1);
  expect(source.region?.width).toBeCloseTo(0.3, 1);
  expect(source).not.toHaveProperty('crop');
});
