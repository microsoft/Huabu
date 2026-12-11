// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { expect, test } from '@playwright/test';

import {
  WEB_NODE_ID as NODE_ID,
  armAnnotate,
  comment,
  drag,
  openStoredPage,
  pictureDifference,
  staged,
} from './webPageAnnotate';

import type * as ProbeModule from '../src/components/Nodes/web/pageProbe';
import type * as ThumbnailModule from '../src/components/Nodes/web/pageThumbnail';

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
  const { canvasId, node, frame } = await openStoredPage(
    page,
    PAGE,
    'Weekly board',
  );

  const destination = await armAnnotate(page, canvasId);

  await expect(frame.locator('#notes')).toHaveText(SCRIPTED);

  // A click selects the page, and the wheel then scrolls it, under the tool.
  const nodeBox = await node.boundingBox();
  if (!nodeBox) throw new Error('Missing node');
  await page.mouse.click(nodeBox.x + 40, nodeBox.y + 40);
  await page.mouse.move(nodeBox.x + 300, nodeBox.y + 200);
  await page.mouse.wheel(0, 150);
  const scrollY = () => frame.locator('body').evaluate(() => window.scrollY);
  await expect.poll(scrollY).toBe(150);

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
  await drag(page, overNotes);
  await expect(page.getByRole('textbox', { name: 'Comment' })).toBeFocused();
  await page.screenshot({ path: testInfo.outputPath('form-open.png') });
  await comment(page, 'Shorten this');

  let comments = await staged(page, destination.threadId);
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
  const differing = await pictureDifference(
    page,
    bytes,
    await node.locator('iframe').screenshot({ scale: 'css' }),
  );
  // The mark over the live page is in its screenshot and not in the picture.
  expect(differing).toBeLessThan(0.04);

  // Over the chart, which holds no text: the picture alone speaks, and it is
  // the same picture, since the page has not changed.
  const chart = await frame.locator('#chart').boundingBox();
  if (!chart) throw new Error('Missing chart');
  const visibleTop = Math.max(chart.y, nodeBox.y) + 6;
  await drag(page, {
    x: chart.x + 60,
    y: visibleTop,
    width: 200,
    height: chart.y + chart.height - visibleTop - 6,
  });
  await comment(page, 'Use bars');
  comments = await staged(page, destination.threadId);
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
  const { node, frame } = await openStoredPage(page, html, 'Probe page');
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
  const { node, frame } = await openStoredPage(page, html, 'Scrolled page');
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
  const differing = await pictureDifference(
    page,
    Buffer.from(pictured.png, 'base64'),
    await node.locator('iframe').screenshot({ scale: 'css' }),
  );
  expect(differing).toBeLessThan(0.01);
});
