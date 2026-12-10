// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { expect, test } from '@playwright/test';

import { injectWebPageProbe } from '@huabu/shared/web-page-probe';

import {
  WEB_NODE_ID,
  armAnnotate,
  comment,
  drag,
  openWebNode,
  pictureDifference,
  staged,
} from './webPageAnnotate';

import type * as CanvasModule from '../src/store/canvasStore';

test.use({ hasTouch: false, isMobile: false });

const paragraphs = Array.from(
  { length: 14 },
  (_, index) =>
    `<p id="p${index + 1}">Paragraph ${index + 1} of the article says something long enough to fill a line of the reader view and wrap onto a second one.</p>`,
).join('');

test("another site's reader view is annotated where the node has scrolled it to", async ({
  page,
}) => {
  await page.route('**/api/web/preview**', (route) =>
    route.fulfill({ json: { label: 'An article', summary: 'About things.' } }),
  );
  await page.route('**/api/web/reader**', (route) =>
    route.fulfill({ json: { html: `<h1>An article</h1>${paragraphs}` } }),
  );
  const { canvasId, node, frame } = await openWebNode(page, {
    label: 'An article',
    src: 'https://article.example.test/post',
    content: 'An article about things.',
  });
  const destination = await armAnnotate(page, canvasId);
  const reader = node.locator('[data-web-reader]');
  await expect(reader).toBeVisible();

  // A click selects the node, and the wheel then scrolls its reader view.
  const nodeBox = await node.boundingBox();
  if (!nodeBox) throw new Error('Missing node');
  await page.mouse.click(nodeBox.x + 40, nodeBox.y + 40);
  await page.mouse.move(nodeBox.x + 300, nodeBox.y + 200);
  await page.mouse.wheel(0, 260);
  await expect.poll(() => reader.evaluate((el) => el.scrollTop)).toBe(260);

  const target = frame.locator('#p6');
  const paragraph = await target.boundingBox();
  if (!paragraph) throw new Error('Missing paragraph');
  const over = {
    x: paragraph.x + 20,
    y: paragraph.y + 4,
    width: 160,
    height: paragraph.height - 8,
  };
  await drag(page, over);
  await comment(page, 'Cut this');

  const comments = await staged(page, destination.threadId);
  expect(comments).toHaveLength(1);
  expect(comments[0]?.quote).toBe(await target.innerText());
  // The end of the paragraph before, up to 80 characters of it.
  expect(comments[0]?.contextBefore).toMatch(/wrap onto a second one\.$/);
  const source = comments[0]?.source;
  if (source?.kind !== 'image' || !source.page || !source.region)
    throw new Error('Expected a page picture');
  // The picture is the part of the view on show, from where it is scrolled.
  const shown = await reader.boundingBox();
  if (!shown) throw new Error('Missing reader');
  expect(source.page).toMatchObject({
    scrollX: 0,
    scrollY: 260,
    width: Math.round(shown.width),
    height: Math.round(shown.height),
    element: 'p#p6',
    quotesText: true,
  });
  expect(source.region.y).toBeCloseTo((over.y - shown.y) / shown.height, 2);

  const picture = await page.request.get(
    `/api/canvas/${canvasId}/artifact/${source.src}`,
  );
  expect(picture.ok()).toBe(true);
  // The mark over the view is in its screenshot and not in the picture.
  expect(
    await pictureDifference(
      page,
      await picture.body(),
      await reader.screenshot({ scale: 'css' }),
      { width: Math.round(shown.width), height: Math.round(shown.height) },
    ),
  ).toBeLessThan(0.04);

  // The mark follows the view as the node scrolls it.
  const mark = node.locator('[data-annotation-mark="staged"]');
  await expect(mark).toHaveCount(1);
  expect((await mark.boundingBox())?.y).toBeCloseTo(over.y, 0);
  await page.mouse.move(nodeBox.x + 300, nodeBox.y + 200);
  await page.mouse.wheel(0, -60);
  await expect.poll(() => reader.evaluate((el) => el.scrollTop)).toBe(200);
  await expect
    .poll(async () => (await mark.boundingBox())?.y)
    .toBeCloseTo(over.y + 60, 0);

  // Too small to read, the node shows its summary card, which the marks of
  // a place in the reader view have nothing to do with.
  await page.evaluate(async () => {
    const canvasPath = '/src/store/canvasStore.ts';
    const { default: canvas } = (await import(
      canvasPath
    )) as typeof CanvasModule;
    await canvas.getState().rfInstance?.setViewport({ x: 0, y: 0, zoom: 0.4 });
  });
  await expect(reader).toHaveCount(0);
  await expect(mark).toHaveCount(0);
});

test('a page that is its own address is given the probe before it is framed', async ({
  page,
}) => {
  const html =
    '<!doctype html><html><body style="margin:0;padding:20px;font-family:system-ui"><h1>Inline page</h1><p id="only">The only paragraph of an inline page.</p></body></html>';
  const { canvasId, frame } = await openWebNode(page, {
    label: 'Inline page',
    src: `data:text/html;charset=utf-8,${encodeURIComponent(html)}`,
  });
  const destination = await armAnnotate(page, canvasId);
  const paragraph = await frame.locator('#only').boundingBox();
  if (!paragraph) throw new Error('Missing paragraph');
  await drag(page, {
    x: paragraph.x + 10,
    y: paragraph.y + 2,
    width: 120,
    height: paragraph.height - 4,
  });
  await comment(page, 'Say more');
  const comments = await staged(page, destination.threadId);
  expect(comments).toHaveLength(1);
  expect(comments[0]).toMatchObject({
    quote: 'The only paragraph of an inline page.',
    contextBefore: 'Inline page',
    source: { kind: 'image', nodeId: WEB_NODE_ID },
  });
  const source = comments[0]?.source;
  if (source?.kind !== 'image') throw new Error('Expected a page picture');
  expect(source.page).toMatchObject({ element: 'p#only', quotesText: true });
});

test('an Interactive View is annotated as the state it shows', async ({
  page,
}) => {
  const definition = {
    protocolVersion: 1,
    ownerThreadId: 'e2e-web-annotate',
    state: {
      schema: {
        type: 'object',
        properties: { day: { type: 'string', maxLength: 20 } },
        required: ['day'],
        additionalProperties: false,
      },
      value: { day: 'Friday' },
    },
    bindings: [],
    actions: [],
  };
  // The view writes the state it is given into its page.
  const renderer = `<!doctype html><html><body style="margin:0;padding:20px;font-family:system-ui">
    <h1>Plan</h1><p id="state">Loading</p>
    <script>
      window.addEventListener('message', function (event) {
        if (event.source !== parent || !event.data || event.data.type !== 'huabu.view.connect') return;
        var port = event.ports[0];
        port.onmessage = function (message) {
          if (message.data.type === 'huabu.view.bootstrap')
            document.querySelector('#state').textContent = 'Departure is on ' + message.data.state.day + '.';
        };
        port.start();
      });
    </script>
  </body></html>`;
  await page.route('**/api/web/preview**', (route) =>
    route.fulfill({ json: { label: 'Plan' } }),
  );
  await page.route('**/api/web/page**', (route) =>
    route.fulfill({
      json: {
        kind: 'html',
        src: `/api/interactive-views/fixture/${WEB_NODE_ID}/renderer?probe=1`,
      },
    }),
  );
  await page.route('**/api/interactive-views/*/*/runtime', (route) =>
    route.fulfill({
      json: {
        resource: {
          nodeId: WEB_NODE_ID,
          rendererArtifact: 'plan.html',
          revision: 'view-1',
          definition,
        },
        data: {},
      },
    }),
  );
  // As the Server serves it to a frame that asks for the probe.
  await page.route('**/api/interactive-views/*/*/renderer**', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: injectWebPageProbe(renderer),
    }),
  );
  const { canvasId, frame } = await openWebNode(page, {
    label: 'Plan',
    src: 'plan.html',
    interactiveView: definition,
  });
  await expect(frame.locator('#state')).toHaveText('Departure is on Friday.');
  const destination = await armAnnotate(page, canvasId);
  const state = await frame.locator('#state').boundingBox();
  if (!state) throw new Error('Missing state');
  await drag(page, {
    x: state.x + 10,
    y: state.y + 2,
    width: 120,
    height: state.height - 4,
  });
  await comment(page, 'Move it to Saturday');
  const comments = await staged(page, destination.threadId);
  expect(comments).toHaveLength(1);
  expect(comments[0]).toMatchObject({
    quote: 'Departure is on Friday.',
    contextBefore: 'Plan',
    source: { kind: 'image', nodeId: WEB_NODE_ID },
  });
  const source = comments[0]?.source;
  if (source?.kind !== 'image') throw new Error('Expected a page picture');
  expect(source.page).toMatchObject({ element: 'p#state', quotesText: true });
});
