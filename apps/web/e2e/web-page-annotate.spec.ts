// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { expect, test } from '@playwright/test';

import { openNewCanvas, personEdits } from './helpers';

import type * as ArtifactModule from '../src/api/artifact';
import type * as QuestionModule from '../src/components/Nodes/question/questionCompose';
import type * as ProbeModule from '../src/components/Nodes/web/pageProbe';
import type * as ThumbnailModule from '../src/components/Nodes/web/pageThumbnail';
import type * as CanvasModule from '../src/store/canvasStore';
import type * as ChatModule from '../src/store/chatStore';
import type * as ToolModule from '../src/store/toolStore';

const NODE_ID = 'node-annotate-web-page';
const SCRIPTED =
  'Figures cover the last seven days; this line was written by a script.';

// A page as an Agent makes one: part of it is written and drawn by script,
// and it is taller than its node.
const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>
body{font-family:system-ui;margin:0;padding:20px;background:#f6f7f9;color:#222}
.grid{display:flex;gap:12px}.card{flex:1;background:#fff;border-radius:10px;padding:12px}
.num{font-size:24px;font-weight:700}h2{margin:24px 0 8px}p{line-height:1.6;margin:0 0 12px}
#chart{background:#fff;border-radius:10px;display:block}
</style></head><body>
<h1>Weekly board</h1>
<div class="grid">
<div class="card"><div>Visits</div><div class="num">12,480</div></div>
<div class="card"><div>Sign-ups</div><div class="num">642</div></div>
</div>
<h2>Trend</h2>
<canvas id="chart" width="560" height="160"></canvas>
<h2 id="notes-title">Notes</h2>
<p id="notes"></p>
<p id="second">The sign-up entry moved up to the <strong>second screen</strong>, and the confirmation step now follows registration.</p>
<p>The first screen keeps one sentence and one button.</p>
<p>Mobile plays the demo on tap.</p>
<p>The footer carries the policy links.</p>
<script>
document.getElementById('notes').textContent = ${JSON.stringify(SCRIPTED)};
var ctx = document.getElementById('chart').getContext('2d');
ctx.strokeStyle = '#2e90ff'; ctx.lineWidth = 3; ctx.beginPath();
[[20,140],[130,110],[240,120],[350,70],[460,50],[540,20]].forEach(function(p,i){ i?ctx.lineTo(p[0],p[1]):ctx.moveTo(p[0],p[1]); });
ctx.stroke();
</script>
</body></html>`;

test.use({ hasTouch: false, isMobile: false });

test('a rectangle over a live page stages its text, its element and a picture of the page as shown', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openNewCanvas(page);
  await page.keyboard.press('Escape');
  const canvasId = page.url().split('/canvas/')[1]?.split(/[?#]/)[0];
  if (!canvasId) throw new Error('Missing Space');

  const src = await page.evaluate(
    async ({ id, html }) => {
      const artifactPath = '/src/api/artifact.ts';
      const { uploadHtml } = (await import(
        artifactPath
      )) as typeof ArtifactModule;
      return uploadHtml(
        new File([html], 'board.html', { type: 'text/html' }),
        id,
      );
    },
    { id: canvasId, html: PAGE },
  );
  const response = await page.request.post(`/api/canvas/${canvasId}/execute`, {
    data: {
      edits: personEdits([
        {
          type: 'CREATE_NODES',
          nodes: [
            {
              id: NODE_ID,
              nodeType: 'web',
              data: { label: 'Weekly board', src },
              position: { x: 60, y: 60 },
              size: { width: 640, height: 420 },
            },
          ],
        },
      ]),
    },
  });
  expect(response.ok(), await response.text()).toBe(true);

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
      placementPoint: { x: 800, y: 60 },
      binding: { kind: 'internal' },
      mode: 'ask',
      label: 'Reviewer',
    });
    await awaitQuestionCreation(id, created.nodeId);
    const rf = canvas.getState().rfInstance;
    if (!rf) throw new Error('Missing canvas instance');
    await rf.setViewport({ x: 0, y: 0, zoom: 1 });
    useToolStore.getState().chooseCanvasTool('annotate', false);
    return created;
  }, canvasId);

  const node = page.locator(`.react-flow__node[data-id="${NODE_ID}"]`);
  await expect(node.locator('[data-web-reading] iframe')).toBeVisible();
  const frame = node.frameLocator('iframe');
  await expect(frame.locator('#notes')).toHaveText(SCRIPTED);
  const ready = () =>
    page.evaluate(async (id) => {
      const probePath = '/src/components/Nodes/web/pageProbe.ts';
      const { isPageProbeReady } = (await import(
        probePath
      )) as typeof ProbeModule;
      return isPageProbeReady(id);
    }, NODE_ID);
  await expect.poll(ready).toBe(true);

  // A click selects the page, and the wheel then scrolls it, under the tool.
  const nodeBox = await node.boundingBox();
  if (!nodeBox) throw new Error('Missing node');
  await page.mouse.click(nodeBox.x + 40, nodeBox.y + 40);
  await page.mouse.move(nodeBox.x + 300, nodeBox.y + 200);
  await page.mouse.wheel(0, 150);
  const scrollY = () => frame.locator('body').evaluate(() => window.scrollY);
  await expect.poll(scrollY).toBe(150);

  const drag = async (box: {
    x: number;
    y: number;
    width: number;
    height: number;
  }) => {
    await page.mouse.move(box.x, box.y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width, box.y + box.height, { steps: 6 });
    await page.mouse.up();
  };
  const comment = async (text: string) => {
    const input = page.getByRole('textbox', { name: 'Comment', exact: true });
    await expect(input).toBeFocused();
    await input.fill(text);
    await input.press('Enter');
    await expect(input).toHaveCount(0);
  };
  const staged = () =>
    page.evaluate(async (id) => {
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
    }, destination.threadId);

  // Over a corner of the paragraph a script wrote: the whole paragraph is
  // quoted, as the page shows it now.
  const notes = await frame.locator('#notes').boundingBox();
  if (!notes) throw new Error('Missing paragraph');
  const overNotes = {
    x: notes.x + 30,
    y: notes.y + 4,
    width: 120,
    height: notes.height - 8,
  };
  await drag(overNotes);
  await expect(page.getByRole('textbox', { name: 'Comment' })).toBeFocused();
  await page.screenshot({ path: testInfo.outputPath('form-open.png') });
  await comment('Shorten this');

  let comments = await staged();
  expect(comments).toHaveLength(1);
  expect(comments[0]).toMatchObject({
    quote: SCRIPTED,
    contextBefore: 'Notes',
    source: { kind: 'image', nodeId: NODE_ID },
  });
  expect(comments[0]?.contextAfter).toContain('The sign-up entry moved up');
  const first = comments[0]?.source;
  if (first?.kind !== 'image' || !first.page || !first.region)
    throw new Error('Expected a page picture');
  expect(first.page).toMatchObject({
    scrollY: 150,
    width: 640,
    height: 420,
    element: 'p#notes',
    quotesText: true,
  });
  expect(first.region.x).toBeCloseTo((overNotes.x - nodeBox.x) / 640, 2);
  expect(first.region.y).toBeCloseTo((overNotes.y - nodeBox.y) / 420, 2);

  // The mark stays on what was pointed at.
  const mark = node.locator('[data-annotation-mark="staged"]');
  await expect(mark).toHaveCount(1);
  const markBox = await mark.boundingBox();
  expect(markBox?.x).toBeCloseTo(overNotes.x, 0);
  expect(markBox?.y).toBeCloseTo(overNotes.y, 0);

  // The stored picture is the page as shown: scrolled, with what scripts
  // wrote and drew.
  const picture = await page.request.get(
    `/api/canvas/${canvasId}/artifact/${first.src}`,
  );
  expect(picture.ok()).toBe(true);
  expect(picture.headers()['content-type']).toContain('image/png');
  const bytes = await picture.body();
  await testInfo.attach('picture', { body: bytes, contentType: 'image/png' });
  await node
    .locator('iframe')
    .screenshot({ path: testInfo.outputPath('live-page.png') });
  const differing = await page.evaluate(
    async ({ stored, live }) => {
      const load = (data: string) =>
        new Promise<HTMLImageElement>((resolve, reject) => {
          const image = new Image();
          image.onload = () => resolve(image);
          image.onerror = () => reject(new Error('load failed'));
          image.src = `data:image/png;base64,${data}`;
        });
      const pixels = async (data: string) => {
        const canvas = document.createElement('canvas');
        canvas.width = 640;
        canvas.height = 420;
        const context = canvas.getContext('2d');
        if (!context) throw new Error('Missing 2D context');
        context.drawImage(await load(data), 0, 0, 640, 420);
        return context.getImageData(0, 0, 640, 420).data;
      };
      const [a, b] = await Promise.all([pixels(stored), pixels(live)]);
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
      stored: bytes.toString('base64'),
      live: (
        await node.locator('iframe').screenshot({ scale: 'css' })
      ).toString('base64'),
    },
  );
  // The mark over the live page is in its screenshot and not in the picture.
  expect(differing).toBeLessThan(0.04);

  // Over the chart, which holds no text: the picture alone speaks, and it is
  // the same picture, since the page has not changed.
  const chart = await frame.locator('#chart').boundingBox();
  if (!chart) throw new Error('Missing chart');
  const visibleTop = Math.max(chart.y, nodeBox.y) + 6;
  await drag({
    x: chart.x + 60,
    y: visibleTop,
    width: 200,
    height: chart.y + chart.height - visibleTop - 6,
  });
  await comment('Use bars');
  comments = await staged();
  expect(comments).toHaveLength(2);
  expect(comments[1]).toMatchObject({
    quote: 'Weekly board',
    contextBefore: '',
    source: { kind: 'image', nodeId: NODE_ID, src: first.src },
  });
  const second = comments[1]?.source;
  if (second?.kind !== 'image') throw new Error('Expected a page picture');
  expect(second.page).toMatchObject({
    element: 'canvas#chart',
    quotesText: false,
  });
  await expect(mark).toHaveCount(2);

  // Scrolling the page moves the marks with what they point at.
  await page.mouse.move(nodeBox.x + 300, nodeBox.y + 200);
  await page.mouse.wheel(0, -100);
  await expect.poll(scrollY).toBe(50);
  await expect
    .poll(async () => (await mark.first().boundingBox())?.y)
    .toBeCloseTo(overNotes.y + 100, 0);
  await page.screenshot({ path: testInfo.outputPath('marks.png') });
});

test('the page probe reads what is shown: whole words, no hidden text, selectors that select', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openNewCanvas(page);
  await page.keyboard.press('Escape');
  const canvasId = page.url().split('/canvas/')[1]?.split(/[?#]/)[0];
  if (!canvasId) throw new Error('Missing Space');
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
body{font-family:system-ui;margin:0;padding:20px}p{margin:0 0 16px;line-height:24px}
</style></head><body>
<p id="lines">First<br>Second <em>third</em> <strong>fourth</strong> un<b>split</b><span style="visibility:hidden"> secret</span></p>
<p class="md:note w-[200px]">Styled words</p>
<div style="transform:scale(.5);transform-origin:0 0;width:400px"><canvas id="scaled" width="400" height="100" style="display:block"></canvas></div>
<script>
var c = document.getElementById('scaled').getContext('2d');
c.fillStyle = '#2e90ff'; c.fillRect(0, 0, 400, 100);
</script>
</body></html>`;
  const src = await page.evaluate(
    async ({ id, html }) => {
      const artifactPath = '/src/api/artifact.ts';
      const { uploadHtml } = (await import(
        artifactPath
      )) as typeof ArtifactModule;
      return uploadHtml(
        new File([html], 'probe.html', { type: 'text/html' }),
        id,
      );
    },
    { id: canvasId, html },
  );
  const response = await page.request.post(`/api/canvas/${canvasId}/execute`, {
    data: {
      edits: personEdits([
        {
          type: 'CREATE_NODES',
          nodes: [
            {
              id: NODE_ID,
              nodeType: 'web',
              data: { label: 'Probe page', src },
              position: { x: 60, y: 60 },
              size: { width: 640, height: 420 },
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
  const node = page.locator(`.react-flow__node[data-id="${NODE_ID}"]`);
  await expect(node.locator('[data-web-reading] iframe')).toBeVisible();
  const frame = node.frameLocator('iframe');
  const ask = (box: {
    left: number;
    top: number;
    right: number;
    bottom: number;
  }) =>
    page.evaluate(
      async ({ id, box }) => {
        const probePath = '/src/components/Nodes/web/pageProbe.ts';
        const { probePage } = (await import(probePath)) as typeof ProbeModule;
        return probePage(id, box);
      },
      { id: NODE_ID, box },
    );
  // The frame's own coordinates: its viewport starts at the node's corner.
  const origin = await node.locator('iframe').boundingBox();
  if (!origin) throw new Error('Missing frame');
  const inFrame = async (selector: string) => {
    const box = await frame.locator(selector).boundingBox();
    if (!box) throw new Error(`Missing ${selector}`);
    return {
      left: box.x - origin.x,
      top: box.y - origin.y,
      right: box.x - origin.x + box.width,
      bottom: box.y - origin.y + box.height,
    };
  };
  await expect
    .poll(async () => (await ask(await inFrame('#lines')))?.text)
    .toBe(
      // A line break and the space between inline elements keep words apart;
      // a word split across elements stays whole; hidden text is left out.
      'First Second third fourth unsplit',
    );

  const styled = await ask(await inFrame('p.md\\:note'));
  expect(styled?.text).toBe('Styled words');
  expect(styled?.contextBefore).toBe('First Second third fourth unsplit');
  // The reported path selects the element it names.
  expect(styled?.element).toBe('body > p.md\\:note.w-\\[200px\\]');
  await expect(frame.locator(styled?.element ?? 'none')).toHaveText(
    'Styled words',
  );

  // A canvas inside a scaled element keeps its layout size in the document
  // the picture is drawn from, so the scale applies once.
  const drawn = await ask(await inFrame('#scaled'));
  expect(drawn?.element).toBe('canvas#scaled');
  const picture =
    /<img src="data:image\/png[^"]*" style="([^"]*)" id="scaled">/.exec(
      drawn?.html ?? '',
    )?.[1];
  expect(picture).toContain('display:block;');
  expect(picture).toMatch(/(^|;)width:400px;/);
  expect(picture).toMatch(/(^|;)height:100px;/);
});

test('a scrolled page is pictured as shown: fixed and pinned elements, scripted rules, hidden canvases', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openNewCanvas(page);
  await page.keyboard.press('Escape');
  const canvasId = page.url().split('/canvas/')[1]?.split(/[?#]/)[0];
  if (!canvasId) throw new Error('Missing Space');
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;font-family:system-ui}
.bar{position:fixed;top:0;left:50%;translate:-50% 0;width:300px;height:40px;background:#123456;color:#fff}
#badge{position:fixed;right:10px;bottom:10px}
.pin{position:absolute;top:400px;left:300px;width:120px;height:40px;background:#e5484d}
.card{margin:60px 20px 0;height:120px;background:#dddddd}
canvas.scratch{display:none}
main{height:1200px}
</style></head><body>
<div class="bar">Fixed bar</div><div class="pin">Pinned</div><canvas id="badge" width="120" height="60"></canvas>
<main><div class="card">One</div><div class="card">Two</div><canvas class="scratch" width="50" height="50"></canvas><p id="ruled">Ruled</p></main>
<script>
var badge = document.getElementById('badge').getContext('2d');
badge.fillStyle = '#16a34a'; badge.fillRect(0, 0, 120, 60);
var sheet = document.styleSheets[0];
sheet.insertRule('#ruled{margin:20px;padding:10px;background:#2e90ff;color:#fff}', sheet.cssRules.length);
</script>
</body></html>`;
  const src = await page.evaluate(
    async ({ id, html }) => {
      const artifactPath = '/src/api/artifact.ts';
      const { uploadHtml } = (await import(
        artifactPath
      )) as typeof ArtifactModule;
      return uploadHtml(
        new File([html], 'scrolled.html', { type: 'text/html' }),
        id,
      );
    },
    { id: canvasId, html },
  );
  const response = await page.request.post(`/api/canvas/${canvasId}/execute`, {
    data: {
      edits: personEdits([
        {
          type: 'CREATE_NODES',
          nodes: [
            {
              id: NODE_ID,
              nodeType: 'web',
              data: { label: 'Scrolled page', src },
              position: { x: 60, y: 60 },
              size: { width: 640, height: 420 },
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
  const node = page.locator(`.react-flow__node[data-id="${NODE_ID}"]`);
  await expect(node.locator('[data-web-reading] iframe')).toBeVisible();
  const frame = node.frameLocator('iframe');
  await expect(frame.locator('#ruled')).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(async (id) => {
        const probePath = '/src/components/Nodes/web/pageProbe.ts';
        const { isPageProbeReady, scrollPageBy } = (await import(
          probePath
        )) as typeof ProbeModule;
        if (!isPageProbeReady(id)) return false;
        scrollPageBy(id, 0, 150);
        return true;
      }, NODE_ID),
    )
    .toBe(true);
  await expect
    .poll(() => frame.locator('body').evaluate(() => window.scrollY))
    .toBeGreaterThanOrEqual(150);
  const scrollY = await frame.locator('body').evaluate(() => window.scrollY);

  const origin = await node.locator('iframe').boundingBox();
  const second = await frame.locator('.card').nth(1).boundingBox();
  if (!origin || !second) throw new Error('Missing boxes');
  const pictured = await page.evaluate(
    async ({ id, box }) => {
      const probePath = '/src/components/Nodes/web/pageProbe.ts';
      const picturePath = '/src/components/Nodes/web/pageThumbnail.ts';
      const { probePage } = (await import(probePath)) as typeof ProbeModule;
      const { drawPagePicture } = (await import(
        picturePath
      )) as typeof ThumbnailModule;
      const result = await probePage(id, box);
      if (!result) throw new Error('The page did not answer');
      const blob = await drawPagePicture({
        html: result.html,
        width: result.width,
        height: result.height,
        dark: result.dark,
        scroll: { x: result.scrollX, y: result.scrollY },
      });
      if (!blob) throw new Error('The page was not drawn');
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let binary = '';
      for (const byte of bytes) binary += String.fromCharCode(byte);
      return {
        element: result.element,
        scrollY: result.scrollY,
        png: btoa(binary),
      };
    },
    {
      id: NODE_ID,
      box: {
        left: second.x - origin.x + 10,
        top: second.y - origin.y + 10,
        right: second.x - origin.x + 200,
        bottom: second.y - origin.y + 60,
      },
    },
  );
  expect(pictured.scrollY).toBe(scrollY);
  // Two cards share their class; the path names the second.
  expect(pictured.element).toBe('body > main > div.card:nth-of-type(2)');
  await expect(frame.locator(pictured.element)).toHaveText('Two');

  // The fixed bar is still centred at the top and the fixed canvas in its
  // corner, the pinned box has moved up with the document, the rule a script
  // inserted is applied, and the hidden canvas takes no room.
  const differing = await page.evaluate(
    async ({ stored, live }) => {
      const load = (data: string) =>
        new Promise<HTMLImageElement>((resolve, reject) => {
          const image = new Image();
          image.onload = () => resolve(image);
          image.onerror = () => reject(new Error('load failed'));
          image.src = `data:image/png;base64,${data}`;
        });
      const pixels = async (data: string) => {
        const canvas = document.createElement('canvas');
        canvas.width = 640;
        canvas.height = 420;
        const context = canvas.getContext('2d');
        if (!context) throw new Error('Missing 2D context');
        context.drawImage(await load(data), 0, 0, 640, 420);
        return context.getImageData(0, 0, 640, 420).data;
      };
      const [a, b] = await Promise.all([pixels(stored), pixels(live)]);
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
      stored: pictured.png,
      live: (
        await node.locator('iframe').screenshot({ scale: 'css' })
      ).toString('base64'),
    },
  );
  expect(differing).toBeLessThan(0.01);
});
