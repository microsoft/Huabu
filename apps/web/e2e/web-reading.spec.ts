// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { writeFile } from 'node:fs/promises';

import { expect, test } from '@playwright/test';

import { openNewCanvas, personEdits } from './helpers';

import type * as Thumbnails from '../src/components/Nodes/web/pageThumbnail';
import type * as StoreModule from '../src/store/canvasStore';
import type * as PreviewActions from '../src/store/previewWorkspace/actions';
import type { Page } from '@playwright/test';

async function setViewport(page: Page, zoom: number, x = 0) {
  await page.evaluate(
    async ({ zoom, x }) => {
      const path = '/src/store/canvasStore.ts';
      const { default: store } = (await import(path)) as typeof StoreModule;
      const rf = store.getState().rfInstance;
      if (!rf) throw new Error('Missing canvas instance');
      await rf.setViewport({ x, y: 0, zoom });
    },
    { zoom, x },
  );
}

for (const interactive of [false, true]) {
  test(`${interactive ? 'Interactive View' : 'ordinary HTML'} is live at its authored layout until too small to read`, async ({
    page,
  }, testInfo) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const summary =
      'December weekend, departure Friday.\n\n- Friday: arrive in Jiangshan\n- Saturday: climb Jianglang Mountain\n- Sunday: return home\n- Confirm train times and park access';
    const definition = {
      protocolVersion: 1,
      ownerThreadId: 'e2e-web-reading',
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
      actions: [{ actionId: 'save', kind: 'state.replace' }],
    };
    let nodeId = '';
    let runtimeRequests = 0;
    let saves = 0;
    let revision = 'view-1';
    let failNextRuntime = interactive;
    await page.route('**/api/web/preview**', (route) =>
      route.fulfill({ json: { label: 'Weekend guide', summary } }),
    );
    // The page is live as soon as the node exists, before the test has read
    // its ID, so each route answers for whichever node asks.
    await page.route('**/api/web/page**', (route) => {
      const requested = new URL(route.request().url()).searchParams.get(
        'nodeId',
      );
      return route.fulfill({
        json: {
          kind: 'html',
          src: interactive
            ? `/api/interactive-views/fixture/${requested}/renderer`
            : '/api/canvas/fixture/artifact/reading-fixture.html',
        },
      });
    });
    let viewNodeId = '';
    const resource = () => ({
      nodeId: viewNodeId,
      rendererArtifact: 'reading-fixture.html',
      revision,
      definition,
    });
    await page.route('**/api/interactive-views/*/*/runtime', (route) => {
      viewNodeId = route.request().url().split('/').at(-2) ?? '';
      runtimeRequests += 1;
      if (failNextRuntime) {
        failNextRuntime = false;
        return route.fulfill({
          status: 503,
          json: { error: 'Runtime temporarily unavailable' },
        });
      }
      return route.fulfill({ json: { resource: resource(), data: {} } });
    });
    await page.route('**/api/interactive-views/*/*/invoke', async (route) => {
      expect(route.request().method()).toBe('POST');
      expect(route.request().postDataJSON()).toEqual({
        actionId: 'save',
        input: {
          revision,
          value: { day: 'Saturday' },
        },
      });
      saves += 1;
      definition.state.value.day = 'Saturday';
      revision = `view-${saves + 1}`;
      await route.fulfill({
        json: {
          kind: 'state.replace',
          result: { revision, state: definition.state.value },
          resource: resource(),
        },
      });
    });
    const html = `<!doctype html><html><body>
      <h1>Full weekend itinerary</h1>
      <p id="state">Waiting for host</p>
      <button id="save">Choose Saturday</button>
      <script>
        let port, view;
        window.addEventListener('message', (event) => {
          if (event.source !== parent || event.data?.type !== 'huabu.view.connect') return;
          port = event.ports[0];
          port.onmessage = ({ data }) => {
            if (data.type === 'huabu.view.bootstrap') {
              view = data;
              document.querySelector('#state').textContent = data.state.day;
            } else if (data.type === 'huabu.view.outcome' && data.status === 'success') {
              document.querySelector('#state').textContent = data.result.state.day;
            }
          };
          port.start();
        });
        document.querySelector('#save').onclick = () => {
          if (!${interactive}) {
            document.querySelector('#state').textContent = 'Saturday';
            return;
          }
          port.postMessage({
            type: 'huabu.view.intent', protocolVersion: 1, nodeId: view.nodeId,
            requestId: 'save-day', actionId: 'save',
            input: { revision: view.revision, value: { day: 'Saturday' } }
          });
        };
      </script>
    </body></html>`;
    await page.route('**/api/interactive-views/*/*/renderer', (route) =>
      route.fulfill({ contentType: 'text/html', body: html }),
    );
    await page.route('**/artifact/reading-fixture.html', (route) =>
      route.fulfill({ contentType: 'text/html', body: html }),
    );
    await openNewCanvas(page);
    await page.keyboard.press('Escape');
    const canvasId = page.url().split('/canvas/')[1]?.split(/[?#]/)[0];
    const response = await page.request.post(
      `/api/canvas/${canvasId}/execute`,
      {
        data: {
          edits: personEdits([
            {
              type: 'CREATE_NODES',
              nodes: [
                {
                  nodeType: 'web',
                  data: {
                    label: 'Weekend guide',
                    src: 'reading-fixture.html',
                    summary,
                    ...(interactive ? { interactiveView: definition } : {}),
                  },
                  position: { x: 100, y: 100 },
                  size: { width: 508, height: 401 },
                },
              ],
            },
          ]),
        },
      },
    );
    expect(response.ok(), await response.text()).toBe(true);
    const node = page.locator('.react-flow__node-web');
    await expect(node).toBeVisible();
    nodeId = (await node.getAttribute('data-id')) ?? '';
    expect(nodeId).not.toBe('');
    await setViewport(page, 1);
    // A page stored in the Space is live at once; no summary card stands in.
    await expect(node.locator('[data-web-reading]')).toBeVisible();
    await expect(node.locator('.preview-card')).toHaveCount(0);
    expect(await node.boundingBox()).toMatchObject({ width: 508, height: 401 });
    if (interactive) {
      await expect(node.getByRole('status')).toHaveText(
        'Could not initialize page interactions. Try again.',
      );
      await expect(node.locator('iframe')).toHaveCount(0);
      await node.screenshot({
        path: testInfo.outputPath('bootstrap-error.png'),
      });
      await node.getByRole('button', { name: 'Retry', exact: true }).click();
    }
    const frame = node.frameLocator('iframe');
    await expect(
      frame.getByRole('heading', { name: 'Full weekend itinerary' }),
    ).toBeVisible();
    await expect(node.locator('iframe')).toHaveAttribute(
      'sandbox',
      'allow-scripts allow-forms',
    );
    await expect(node.locator('iframe')).toHaveAttribute('inert', '');
    if (interactive) await expect(frame.locator('#state')).toHaveText('Friday');
    expect(runtimeRequests).toBe(interactive ? 2 : 0);

    await node.locator('[data-web-interaction-shield]').click();
    await expect(node.locator('iframe')).not.toHaveAttribute('inert');
    await frame.getByRole('button', { name: 'Choose Saturday' }).click();
    await expect(frame.locator('#state')).toHaveText('Saturday');
    expect(saves).toBe(interactive ? 1 : 0);
    await setViewport(page, 1.95);
    await expect(frame.locator('#state')).toHaveText('Saturday');
    expect(runtimeRequests).toBe(interactive ? 2 : 0);
    await node.screenshot({ path: testInfo.outputPath('reading.png') });

    await setViewport(page, 1.95, -5000);
    await expect(node.locator('iframe')).toHaveCount(0);
    await setViewport(page, 1.95);
    await expect(node.locator('iframe')).toHaveCount(1);
    if (interactive)
      await expect(frame.locator('#state')).toHaveText('Saturday');
    // The page keeps the node's authored size as its layout viewport: zoom
    // scales it whole and never reflows it.
    const layoutWidth = () =>
      frame.locator('body').evaluate(() => window.innerWidth);
    const requestsBeforeZoom = runtimeRequests;
    const authoredWidth = await layoutWidth();
    expect(authoredWidth).toBeGreaterThan(480);
    expect(authoredWidth).toBeLessThanOrEqual(508);
    for (const zoom of [1, 0.5, 0.3]) {
      await setViewport(page, zoom);
      await expect(node.locator('iframe')).toHaveCount(1);
      expect(await layoutWidth()).toBe(authoredWidth);
    }
    if (interactive)
      await expect(frame.locator('#state')).toHaveText('Saturday');
    // Zooming keeps the same page mounted: nothing is loaded again.
    expect(runtimeRequests).toBe(requestsBeforeZoom);
    await node.screenshot({ path: testInfo.outputPath('zoomed-out.png') });
    // 508 x 401 at 19% is 96 x 76: too small to read, so a still image of
    // the page stands in rather than a title or a summary card.
    await setViewport(page, 0.19);
    await expect(node.locator('iframe')).toHaveCount(0);
    const thumbnail = node.locator('[data-web-thumbnail]');
    await expect(thumbnail).toBeVisible();
    await expect
      .poll(() =>
        thumbnail.evaluate((image: HTMLImageElement) => image.naturalWidth),
      )
      .toBeGreaterThan(0);
    await expect(node.locator('.preview-card')).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath('thumbnail.png') });
    // Zooming back in swaps the live page in again.
    await setViewport(page, 1);
    await expect(node.locator('iframe')).toHaveCount(1);
    await expect(thumbnail).toHaveCount(0);
    await setViewport(page, 0.19);
    await expect(thumbnail).toBeVisible();
    if (interactive) {
      failNextRuntime = true;
      await page.evaluate(async (id) => {
        const path = '/src/store/previewWorkspace/actions.ts';
        const { openPreviewNode } = (await import(
          path
        )) as typeof PreviewActions;
        openPreviewNode(id, { transient: false });
      }, nodeId);
      const preview = page.locator('[data-preview-active="true"]');
      await expect(preview.getByRole('status')).toHaveText(
        'Could not initialize page interactions. Try again.',
      );
      await expect(preview.locator('iframe')).toHaveCount(0);
      await preview.getByRole('button', { name: 'Retry', exact: true }).click();
      await expect(preview.frameLocator('iframe').locator('#state')).toHaveText(
        'Saturday',
      );
    }
    expect(errors).toEqual([]);
  });
}

test("drawing a still image fetches none of the page's resources", async ({
  page,
}) => {
  // The live page is framed under the application's policy. Its still image
  // is drawn from the same HTML outside any frame, so nothing in that HTML
  // may reach the network on the way.
  const probe = 'https://thumbnail-probe.example.test';
  const fetched: string[] = [];
  await page.route(`${probe}/**`, (route) => {
    fetched.push(new URL(route.request().url()).pathname);
    return route.fulfill({ status: 204, body: '' });
  });
  await page.route('**/artifact/probe-page.html', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><html><head>
        <link rel="stylesheet" href="${probe}/style.css">
        <link rel="preload" as="image" href="${probe}/preload.png">
        <style>@import url("${probe}/import.css"); body { background: url("${probe}/bg.png") }</style>
        </head><body><h1>Board</h1>
        <img src="${probe}/img.png"><img srcset="${probe}/srcset.png 2x">
        <iframe src="${probe}/frame.html"></iframe>
        <video poster="${probe}/poster.png" src="${probe}/video.mp4"></video>
        <audio src="${probe}/audio.mp3" autoplay></audio>
        <object data="${probe}/object.svg"></object><embed src="${probe}/embed.svg">
        <input type="image" src="${probe}/input.png">
        <svg><image href="${probe}/image.png"/></svg>
        <script src="${probe}/script.js"></script>
        </body></html>`,
    }),
  );
  await openNewCanvas(page);
  const drawn = await page.evaluate(async () => {
    const path = '/src/components/Nodes/web/pageThumbnail.ts';
    const { requestThumbnail } = (await import(path)) as typeof Thumbnails;
    const url = await requestThumbnail({
      pageUrl: '/api/canvas/fixture/artifact/probe-page.html',
      sourceId: 'probe-page.html',
      width: 600,
      height: 400,
      bitmapWidth: 256,
      dark: false,
    });
    if (!url) return null;
    const image = new Image();
    image.src = url;
    await image.decode();
    return { width: image.naturalWidth, height: image.naturalHeight };
  });
  expect(drawn).toEqual({ width: 256, height: 171 });
  // Give a stray request time to leave before judging there was none.
  await page.waitForTimeout(1000);
  expect(fetched).toEqual([]);
});

test("a stored page's viewport is the node's size, border included", async ({
  page,
}) => {
  // A page made for 1080px, in a node of 1080px, as an Agent creates it.
  await page.route('**/api/web/preview**', (route) =>
    route.fulfill({ json: { label: 'Board', summary: 'A board' } }),
  );
  await page.route('**/api/web/page**', (route) =>
    route.fulfill({
      json: { kind: 'html', src: '/api/canvas/fixture/artifact/fixed.html' },
    }),
  );
  await page.route('**/artifact/fixed.html', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><style>*{box-sizing:border-box;margin:0}body{width:1080px;height:600px;background:#fff7e6}</style><body><h1>Board</h1></body>',
    }),
  );
  await openNewCanvas(page);
  await page.keyboard.press('Escape');
  const canvasId = page.url().split('/canvas/')[1]?.split(/[?#]/)[0];
  const response = await page.request.post(`/api/canvas/${canvasId}/execute`, {
    data: {
      edits: personEdits([
        {
          type: 'CREATE_NODES',
          nodes: [
            {
              nodeType: 'web',
              data: { label: 'Board', src: 'fixed.html' },
              position: { x: 100, y: 100 },
              size: { width: 1080, height: 600 },
            },
          ],
        },
      ]),
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
  await page.setViewportSize({ width: 1400, height: 900 });
  await setViewport(page, 1);
  const node = page.locator('.react-flow__node-web');
  const frame = node.locator('[data-web-reading] iframe');
  await expect(frame).toHaveCount(1);
  const nodeBox = await node.boundingBox();
  const frameBox = await frame.boundingBox();
  if (!nodeBox || !frameBox) throw new Error('Missing boxes');
  // The page is given the whole node, so it has nothing to scroll.
  expect(Math.round(frameBox.width)).toBe(Math.round(nodeBox.width));
  expect(Math.round(frameBox.height)).toBe(Math.round(nodeBox.height));
  expect(Math.round(frameBox.width)).toBe(1080);
  // The boundary is still there, painted above the page.
  const border = node.locator('[data-node-media-border]');
  await expect(border).toHaveCount(1);
  await expect(border).toHaveCSS('border-top-width', '1px');
  const above = await border.evaluate((element) => {
    const overlay = element.getBoundingClientRect();
    const frameElement = element.parentElement?.querySelector('iframe');
    return {
      overlayWidth: Math.round(overlay.width),
      frameWidth: Math.round(frameElement?.getBoundingClientRect().width ?? 0),
      overlayAfterFrame:
        !!frameElement &&
        !!(
          frameElement.compareDocumentPosition(element) &
          Node.DOCUMENT_POSITION_FOLLOWING
        ),
    };
  });
  expect(above).toEqual({
    overlayWidth: 1080,
    frameWidth: 1080,
    overlayAfterFrame: true,
  });
});

test('resizing a selected stored page follows the pointer across its frame', async ({
  page,
}) => {
  await page.route('**/api/web/preview**', (route) =>
    route.fulfill({ json: { label: 'Board', summary: 'A board' } }),
  );
  await page.route('**/api/web/page**', (route) =>
    route.fulfill({
      json: { kind: 'html', src: '/api/canvas/fixture/artifact/board.html' },
    }),
  );
  await page.route('**/artifact/board.html', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><body style="margin:0;background:#fff7e6"><h1>Board</h1></body>',
    }),
  );
  await openNewCanvas(page);
  await page.keyboard.press('Escape');
  const canvasId = page.url().split('/canvas/')[1]?.split(/[?#]/)[0];
  const response = await page.request.post(`/api/canvas/${canvasId}/execute`, {
    data: {
      edits: personEdits([
        {
          type: 'CREATE_NODES',
          nodes: [
            {
              nodeType: 'web',
              data: { label: 'Board', src: 'board.html' },
              position: { x: 100, y: 100 },
              size: { width: 700, height: 500 },
            },
          ],
        },
      ]),
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
  await setViewport(page, 1);
  const node = page.locator('.react-flow__node-web');
  await expect(node.locator('iframe')).toHaveCount(1);
  // Select it: the page now takes the pointer, as a frame does.
  await node.locator('[data-web-interaction-shield]').click();
  await expect(node.locator('iframe')).not.toHaveAttribute('inert');

  const handle = node.locator('.react-flow__resize-control.bottom.right');
  const grip = await handle.boundingBox();
  if (!grip) throw new Error('Missing resize handle');
  const startX = grip.x + grip.width / 2;
  const startY = grip.y + grip.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  // Inward, across the frame: each step must still reach the Canvas.
  const widths: number[] = [];
  for (let step = 1; step <= 6; step += 1) {
    await page.mouse.move(startX - step * 40, startY - step * 30, {
      steps: 3,
    });
    widths.push(Math.round((await node.boundingBox())?.width ?? 0));
  }
  await page.mouse.up();
  for (let index = 1; index < widths.length; index += 1)
    expect(widths[index]).toBeLessThan(widths[index - 1]);
  expect(widths.at(-1)).toBeGreaterThan(440);
  expect(widths.at(-1)).toBeLessThan(480);
  // Released: the page takes the pointer again.
  await expect(node.locator('iframe')).not.toHaveClass(/pointer-events-none/);
});

test('bounds the lifecycle of twelve DOM-heavy interactive pages on one canvas', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 2800, height: 1600 });
  const definition = {
    protocolVersion: 1,
    ownerThreadId: 'e2e-web-load',
    state: {
      schema: { type: 'object', properties: {}, additionalProperties: false },
      value: {},
    },
    bindings: [],
    actions: [],
  };
  let runtimeRequests = 0;
  await page.route('**/api/web/preview**', (route) =>
    route.fulfill({
      json: {
        label: 'Heavy page',
        summary: '- Overview only\n- Open to interact',
      },
    }),
  );
  await page.route('**/api/web/page**', (route) => {
    const nodeId = new URL(route.request().url()).searchParams.get('nodeId');
    return route.fulfill({
      json: {
        kind: 'html',
        src: `/api/interactive-views/fixture/${nodeId}/renderer`,
      },
    });
  });
  await page.route('**/api/interactive-views/*/*/runtime', (route) => {
    runtimeRequests += 1;
    const nodeId = route.request().url().split('/').at(-2);
    return route.fulfill({
      json: {
        resource: {
          nodeId,
          rendererArtifact: 'heavy.html',
          revision: 'v1',
          definition,
        },
        data: {},
      },
    });
  });
  await page.route('**/api/interactive-views/*/*/renderer', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><html><body><button id="counter">Count: 0</button>
        <div id="items">${'<div>Rendered item <span>Details</span></div>'.repeat(750)}</div>
        <script>
          let count = 0;
          document.querySelector('#counter').onclick = (event) => { event.target.textContent = 'Count: ' + ++count; };
          let tick = 0;
          function animate() {
            document.querySelector('#items').style.transform = 'translateX(' + (++tick % 5) + 'px)';
            requestAnimationFrame(animate);
          }
          requestAnimationFrame(animate);
        </script></body></html>`,
    }),
  );
  await openNewCanvas(page);
  await page.keyboard.press('Escape');
  const canvasId = page.url().split('/canvas/')[1]?.split(/[?#]/)[0];
  const response = await page.request.post(`/api/canvas/${canvasId}/execute`, {
    data: {
      edits: personEdits([
        {
          type: 'CREATE_NODES',
          nodes: Array.from({ length: 12 }, (_, index) => ({
            nodeType: 'web',
            data: {
              label: `Heavy page ${index}`,
              src: 'heavy.html',
              interactiveView: definition,
            },
            position: {
              x: 180 + (index % 4) * 600,
              y: 100 + Math.floor(index / 4) * 400,
            },
            size: { width: 580, height: 370 },
          })),
        },
      ]),
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
  await setViewport(page, 1);
  const frames = page.locator('[data-web-reading] iframe');
  await expect(frames).toHaveCount(12);
  for (let index = 0; index < 12; index += 1) {
    await expect(
      frames.nth(index).contentFrame().locator('#items > div'),
    ).toHaveCount(750);
  }
  await expect.poll(() => runtimeRequests).toBe(12);
  const intervals = await page.evaluate(
    () =>
      new Promise<number[]>((resolve) => {
        const samples: number[] = [];
        let previous = performance.now();
        function sample(now: number) {
          samples.push(now - previous);
          previous = now;
          if (samples.length === 90) resolve(samples.sort((a, b) => a - b));
          else requestAnimationFrame(sample);
        }
        requestAnimationFrame(sample);
      }),
  );
  const p95 = intervals[Math.floor(intervals.length * 0.95)];
  expect(p95).toBeLessThan(100);
  const timingPath = testInfo.outputPath('frame-timing.json');
  await writeFile(
    timingPath,
    JSON.stringify({
      pages: 12,
      contentElements: 18000,
      samples: 90,
      p95Ms: p95,
      responsivenessBudgetMs: 100,
    }),
  );
  await testInfo.attach('frame-timing.json', {
    path: timingPath,
    contentType: 'application/json',
  });
  const firstId = await page
    .locator('.react-flow__node-web')
    .first()
    .getAttribute('data-id');
  const first = page.locator(`.react-flow__node-web[data-id="${firstId}"]`);
  await first.locator('[data-web-interaction-shield]').click();
  await expect(first.locator('iframe')).not.toHaveAttribute('inert');
  const counter = first
    .frameLocator('iframe')
    .getByRole('button', { name: 'Count: 0' });
  await first.screenshot({ path: testInfo.outputPath('heavy-page.png') });
  await counter.click();
  await expect(first.frameLocator('iframe').getByRole('button')).toHaveText(
    'Count: 1',
  );
  await setViewport(page, 1, -10000);
  await expect(frames).toHaveCount(0);
  // 580 x 370 at 26% is 151 x 96: too small to read, so still images of the
  // pages stand in and nothing stays mounted.
  await setViewport(page, 0.26);
  await expect(frames).toHaveCount(0);
  await expect(page.locator('[data-web-thumbnail]')).toHaveCount(12);
  await expect(page.locator('.preview-card')).toHaveCount(0);
  expect(runtimeRequests).toBe(12);
});
