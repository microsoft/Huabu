// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { expect, test } from '@playwright/test';

import { openNewCanvas, personEdits } from './helpers';

import type * as ArtifactModule from '../src/api/artifact';
import type * as PreviewActions from '../src/store/previewWorkspace/actions';
import type * as ToolModule from '../src/store/toolStore';

const NODE_ID = 'node-touch-picture';

test('tapping a picture in a read-only Note offers Comment, as selecting its text does', async ({
  page,
}) => {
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
    canvas.width = 80;
    canvas.height = 40;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Missing 2D context');
    context.fillStyle = '#3b6fd4';
    context.fillRect(0, 0, 80, 40);
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/png'),
    );
    if (!blob) throw new Error('Missing PNG');
    return uploadImage(
      new File([blob], 'picture.png', { type: 'image/png' }),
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
              id: NODE_ID,
              nodeType: 'note',
              data: {
                label: 'Picture',
                content: `Before.\n\n![](${picture})\n\nAfter.`,
              },
              position: { x: 100, y: 100 },
            },
          ],
        },
      ]),
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
  await page.evaluate(async (nodeId) => {
    const previewPath = '/src/store/previewWorkspace/actions.ts';
    const toolPath = '/src/store/toolStore.ts';
    const { openPreviewNode } = (await import(
      previewPath
    )) as typeof PreviewActions;
    const { useToolStore } = (await import(toolPath)) as typeof ToolModule;
    useToolStore.getState().setInputModePreference('finger');
    openPreviewNode(nodeId, { transient: false, focusEditor: false });
  }, NODE_ID);
  const editor = page.locator('.milkdown-note-preview .ProseMirror');
  await expect(editor).toBeVisible();
  const image = editor.locator('img[src]');
  await expect(image).toBeVisible();
  await image.tap();
  const comment = page.getByRole('button', {
    name: 'Comment on selection',
    exact: true,
  });
  await expect(comment).toBeVisible();
  // Pressing the panel around the Note, outside its content, stands the toolbar
  // down and the focus that follows on the panel does not bring it back.
  const strip = page.getByRole('tablist').first();
  const stripBox = await strip.boundingBox();
  if (!stripBox) throw new Error('Missing tab strip');
  await page.touchscreen.tap(
    stripBox.x + stripBox.width - 3,
    stripBox.y + stripBox.height / 2,
  );
  await expect(comment).toBeHidden();
  await page.waitForTimeout(500);
  await expect(comment).toBeHidden();
  // Coming back to the Note's content brings it back.
  await image.tap();
  await expect(comment).toBeVisible();
  await comment.tap();
  await expect(
    page.getByRole('textbox', { name: 'Comment', exact: true }),
  ).toBeVisible();
});
