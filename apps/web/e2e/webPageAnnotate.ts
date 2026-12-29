// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { expect } from '@playwright/test';

import { openNewCanvas, personEdits } from './helpers';

import type * as ArtifactModule from '../src/api/artifact';
import type * as QuestionModule from '../src/components/Nodes/question/questionCompose';
import type * as ProbeModule from '../src/components/Nodes/web/pageProbe';
import type * as CanvasModule from '../src/store/canvasStore';
import type * as ChatModule from '../src/store/chatStore';
import type * as ToolModule from '../src/store/toolStore';
import type { Page } from '@playwright/test';

/** The Web node every page annotation test points at. */
export const WEB_NODE_ID = 'node-annotate-web-page';

/** The node's size, which is its page's viewport at 100% zoom. */
export const WEB_NODE_SIZE = { width: 640, height: 420 };

/**
 * A Web node in a new Space, showing its page at 100% zoom with the page
 * probe started. `data` is the node's own: its label and where its page is.
 */
export async function openWebNode(page: Page, data: Record<string, unknown>) {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openNewCanvas(page);
  await page.keyboard.press('Escape');
  const canvasId = page.url().split('/canvas/')[1]?.split(/[?#]/)[0];
  if (!canvasId) throw new Error('Missing Space');
  const source =
    typeof data.html === 'string'
      ? {
          src: await page.evaluate(
            async ({ id, html }) => {
              const artifactPath = '/src/api/artifact.ts';
              const { uploadHtml } = (await import(
                artifactPath
              )) as typeof ArtifactModule;
              return uploadHtml(
                new File([html], 'page.html', { type: 'text/html' }),
                id,
              );
            },
            { id: canvasId, html: data.html },
          ),
        }
      : {};
  const { html: _html, ...rest } = data;
  const response = await page.request.post(`/api/canvas/${canvasId}/execute`, {
    data: {
      edits: personEdits([
        {
          type: 'CREATE_NODES',
          nodes: [
            {
              id: WEB_NODE_ID,
              nodeType: 'web',
              data: { ...rest, ...source },
              position: { x: 60, y: 60 },
              size: WEB_NODE_SIZE,
            },
          ],
        },
      ]),
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
  await page.evaluate(async () => {
    const canvasPath = '/src/store/canvasStore.ts';
    const { default: canvas } = (await import(
      canvasPath
    )) as typeof CanvasModule;
    await canvas.getState().rfInstance?.setViewport({ x: 0, y: 0, zoom: 1 });
  });
  const node = page.locator(`.react-flow__node[data-id="${WEB_NODE_ID}"]`);
  await expect(node.locator('[data-web-reading] iframe')).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(async (id) => {
        const probePath = '/src/components/Nodes/web/pageProbe.ts';
        const { isPageProbeReady } = (await import(
          probePath
        )) as typeof ProbeModule;
        return isPageProbeReady(id);
      }, WEB_NODE_ID),
    )
    .toBe(true);
  return { canvasId, node, frame: node.frameLocator('iframe') };
}

/** A page stored in the Space, as a Web node. */
export const openStoredPage = (page: Page, html: string, label: string) =>
  openWebNode(page, { label, html });

/**
 * A conversation for comments to be staged into, and the Annotate tool
 * chosen with the mouse as the pointer.
 */
export function armAnnotate(page: Page, canvasId: string) {
  return page.evaluate(async (id) => {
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
      placementPoint: { x: 800, y: 60 },
      binding: { kind: 'internal' },
      mode: 'ask',
      label: 'Reviewer',
    });
    await awaitQuestionCreation(id, created.nodeId);
    useToolStore.getState().chooseCanvasTool('annotate', false);
    return created;
  }, canvasId);
}

/** Drag a rectangle from its top-left corner to its bottom-right. */
export async function drag(
  page: Page,
  box: { x: number; y: number; width: number; height: number },
) {
  await page.mouse.move(box.x, box.y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width, box.y + box.height, { steps: 6 });
  await page.mouse.up();
}

/** Write a comment in the open form and stage it. */
export async function comment(page: Page, text: string) {
  const input = page.getByRole('textbox', { name: 'Comment', exact: true });
  await expect(input).toBeFocused();
  await input.fill(text);
  // The destination can still be resolving after the form takes focus.
  await expect(
    page.getByRole('button', { name: 'Add to input' }),
  ).toBeEnabled();
  await input.press('Enter');
  await expect(input).toHaveCount(0);
}

/** The comments staged in a conversation's draft. */
export function staged(page: Page, threadId: string) {
  return page.evaluate(async (id) => {
    const chatPath = '/src/store/chatStore.ts';
    const { useChatStore } = (await import(chatPath)) as typeof ChatModule;
    return (
      useChatStore.getState().threadsById[id]?.pendingQuotedComments ?? []
    ).map(({ quote, contextBefore, contextAfter, source }) => ({
      quote,
      contextBefore,
      contextAfter,
      source,
    }));
  }, threadId);
}

/**
 * The share of pixels in which two PNGs of one view differ visibly, both
 * drawn at `size`.
 */
export function pictureDifference(
  page: Page,
  first: Buffer,
  second: Buffer,
  size: { width: number; height: number } = WEB_NODE_SIZE,
) {
  return page.evaluate(
    async ({ first, second, size }) => {
      const load = (data: string) =>
        new Promise<HTMLImageElement>((resolve, reject) => {
          const image = new Image();
          image.onload = () => resolve(image);
          image.onerror = () => reject(new Error('load failed'));
          image.src = `data:image/png;base64,${data}`;
        });
      const pixels = async (data: string) => {
        const canvas = document.createElement('canvas');
        canvas.width = size.width;
        canvas.height = size.height;
        const context = canvas.getContext('2d');
        if (!context) throw new Error('Missing 2D context');
        context.drawImage(await load(data), 0, 0, size.width, size.height);
        return context.getImageData(0, 0, size.width, size.height).data;
      };
      const [a, b] = await Promise.all([pixels(first), pixels(second)]);
      let count = 0;
      for (let index = 0; index < a.length; index += 4) {
        if (
          Math.abs(a[index] - b[index]) +
            Math.abs(a[index + 1] - b[index + 1]) +
            Math.abs(a[index + 2] - b[index + 2]) >
          90
        )
          count += 1;
      }
      return count / (a.length / 4);
    },
    {
      first: first.toString('base64'),
      second: second.toString('base64'),
      size,
    },
  );
}
