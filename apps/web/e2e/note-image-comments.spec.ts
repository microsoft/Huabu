// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { expect, test } from '@playwright/test';

import { openNewCanvas, personEdits } from './helpers';

import type * as QuestionModule from '../src/components/Nodes/question/questionCompose';
import type * as CanvasModule from '../src/store/canvasStore';
import type * as ChatModule from '../src/store/chatStore';
import type * as PreviewActions from '../src/store/previewWorkspace/actions';
import type * as ToolModule from '../src/store/toolStore';

const PICTURE =
  'data:image/gif;base64,R0lGODlhEAAQAIAAAP8AAP///yH5BAAAAAAALAAAAAAQABAAAAIOhI+py+0Po5y02ouz3rUAADs=';

const ways = [
  {
    name: 'picking the image',
    select: async (page: import('@playwright/test').Page) => {
      await page
        .locator('.milkdown-note-preview .ProseMirror img[src]')
        .click();
    },
    quote: `![](${PICTURE})`,
  },
  {
    name: 'selecting text around the image',
    select: async (page: import('@playwright/test').Page) => {
      await page
        .locator('.milkdown-note-preview .ProseMirror p')
        .first()
        .click();
      await page.keyboard.press('ControlOrMeta+a');
    },
    quote: `Before the picture.\n\n![](${PICTURE})\n\nAfter the picture with text.`,
  },
];

for (const way of ways) {
  test(`an expanded Note's image is quoted in place when ${way.name}`, async ({
    page,
  }) => {
    await openNewCanvas(page);
    await page.keyboard.press('Escape');
    const canvasId = page.url().split('/canvas/')[1]?.split(/[?#]/)[0];
    if (!canvasId) throw new Error('Missing Space');
    const response = await page.request.post(
      `/api/canvas/${canvasId}/execute`,
      {
        data: {
          edits: personEdits([
            {
              type: 'CREATE_NODES',
              nodes: [
                {
                  id: 'node-note-image-source',
                  nodeType: 'note',
                  data: {
                    label: 'Image source',
                    content: `Before the picture.\n\n![](${PICTURE})\n\nAfter the picture with text.`,
                  },
                  position: { x: 100, y: 100 },
                },
              ],
            },
          ]),
        },
      },
    );
    expect(response.ok(), await response.text()).toBe(true);
    await expect(page.locator('.react-flow__node-note')).toHaveCount(1);
    const { threadId } = await page.evaluate(
      async ({ canvasId }) => {
        const canvasPath = '/src/store/canvasStore.ts';
        const questionPath =
          '/src/components/Nodes/question/questionCompose.ts';
        const previewPath = '/src/store/previewWorkspace/actions.ts';
        const toolPath = '/src/store/toolStore.ts';
        const { default: canvas, awaitQuestionCreation } = (await import(
          canvasPath
        )) as typeof CanvasModule;
        const { createQuestionNode } = (await import(
          questionPath
        )) as typeof QuestionModule;
        const { openPreviewNode } = (await import(
          previewPath
        )) as typeof PreviewActions;
        const { useToolStore } = (await import(toolPath)) as typeof ToolModule;
        useToolStore.getState().setInputModePreference('mouse');
        const created = createQuestionNode({
          canvasId,
          addNode: canvas.getState().addNode,
          placementPoint: { x: 600, y: 100 },
          binding: { kind: 'internal' },
          mode: 'ask',
          label: 'Comment Reader',
        });
        await awaitQuestionCreation(canvasId, created.nodeId);
        openPreviewNode('node-note-image-source', {
          transient: false,
          focusEditor: false,
        });
        return { threadId: created.threadId };
      },
      { canvasId },
    );
    await expect(
      page.locator('.milkdown-note-preview .ProseMirror img[src]'),
    ).toBeVisible();
    await way.select(page);
    await page
      .getByRole('button', { name: 'Comment on selection', exact: true })
      .click();
    const input = page.getByRole('textbox', { name: 'Comment', exact: true });
    await expect(input).toBeVisible();
    await input.fill('What is this picture?');
    await page.getByRole('button', { name: 'Add to input' }).click();
    const staged = await page.evaluate(
      async ({ threadId }) => {
        const chatPath = '/src/store/chatStore.ts';
        const { useChatStore, selectThreadQuotedComments } = (await import(
          chatPath
        )) as typeof ChatModule;
        return selectThreadQuotedComments(
          useChatStore.getState(),
          threadId,
        ).map((item) => ({ quote: item.quote, source: item.source?.kind }));
      },
      { threadId },
    );
    expect(staged).toEqual([{ quote: way.quote, source: 'note' }]);
  });
}
