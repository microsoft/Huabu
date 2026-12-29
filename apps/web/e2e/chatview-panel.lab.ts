// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';

import { expect, test } from '@playwright/test';

import { paintedMotion } from './chatview-paint';

import type { PaintedFrame } from './chatview-paint';
import type { Page } from '@playwright/test';

declare global {
  interface Window {
    renderReplay: (tick: number, page: number, expanded: boolean) => void;
  }
}

function step(page: Page, tick: number, older = 0, expanded = false) {
  return page.evaluate(
    ([tick, older, expanded]) => {
      const start = performance.timeOrigin + performance.now();
      window.renderReplay(tick, older, expanded);
      return start;
    },
    [tick, older, expanded] as const,
  );
}

test('reading survives history, profiles, tab return and a local permission barrier', async ({
  page,
  context,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (r) => {
    if (
      !['script', 'stylesheet', 'document', 'font', 'image'].includes(
        r.resourceType(),
      )
    )
      errors.push(r.url());
  });
  await page.goto('/?manual');
  const button = (name: string) =>
    page.getByRole('button', { name, exact: true });
  const log = page.getByRole('log');
  await log.hover();
  await page.mouse.wheel(0, -120);
  const distance = () =>
    log.evaluate((e) => e.scrollHeight - e.scrollTop - e.clientHeight);
  await expect.poll(distance).toBeGreaterThan(80);
  const trace = page.getByText('Trace 16.', { exact: true });
  const top = () => trace.evaluate((e) => e.getBoundingClientRect().top);
  const start = await top();
  await button('Earlier history').click();
  await button('Reader').click();
  await expect(page.getByText(/check build/)).toBeVisible();
  await step(page, 30, 1, true);
  await expect(page.getByText('Build · 10%', { exact: true })).toHaveCount(1);
  await button('Developer').click();
  await button('Leave tab').click();
  await step(page, 45, 1, true);
  await button('Return to chat').click();
  await expect.poll(top).toBeCloseTo(start, 0);
  await step(page, 180, 1, true);
  await expect(button('Dismiss simulated request')).toBeVisible();
  await button('Reader').click();
  await button('Dismiss simulated request').click();
  await expect(
    page.getByText(/Review generated files · Dismissed/),
  ).toHaveCount(1);
  await expect.poll(top).toBeCloseTo(start, 0);
  await button('Follow latest').click();
  await step(page, 600, 1, true);
  await expect.poll(distance).toBeLessThan(2);
  await expect(page.getByText('Result 120', { exact: true })).toBeInViewport();
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await button('Copy').last().click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    'const verified120 = true;',
  );
  expect(await page.evaluate(() => Object.keys(localStorage))).toEqual([]);
  expect(errors).toEqual([]);
});

test('the live pressure control keeps advancing during manual reading', async ({
  page,
}) => {
  await page.goto('/');
  await page.getByText('Pressure', { exact: true }).click();
  await page.getByRole('log').hover();
  await page.mouse.wheel(0, -128);
  await page.getByText('Inspect', { exact: true }).click();
  await expect(page.locator('[data-inspector]')).toContainText('reading');
  const trace = page.getByText('Trace 16.', { exact: true });
  const position = () => trace.evaluate((e) => e.getBoundingClientRect().top);
  const before = await position();
  await expect(page.getByAltText('Synthetic build trend')).toBeVisible();
  await expect(page.getByText('Preview loaded', { exact: true })).toHaveCount(
    1,
  );
  await expect(page.getByText('Preview pending', { exact: true })).toHaveCount(
    1,
  );
  await expect(page.locator('[data-inspector]')).toContainText(
    'commit-source-residual',
  );
  await expect.poll(position).toBeCloseTo(before, 0);
});

// Compare actual pixels with the settled tool label, not DOM notification time.
async function firstMatch(
  page: Page,
  frames: PaintedFrame[],
  settled: string,
  rect: { x: number; y: number; width: number; height: number },
) {
  return page.evaluate(
    async ({ frames, rect, settled }) => {
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) throw new Error('Missing canvas');
      const crops = [];
      for (const frame of [...frames, { data: settled }]) {
        const bitmap = await createImageBitmap(
          new Blob(
            [Uint8Array.from(atob(frame.data), (c) => c.charCodeAt(0))],
            { type: 'image/png' },
          ),
        );
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        ctx.drawImage(bitmap, 0, 0);
        bitmap.close();
        crops.push(
          ctx.getImageData(rect.x, rect.y, rect.width, rect.height).data,
        );
      }
      const target = crops.pop();
      if (!target) return null;
      const index = crops.findIndex((c) => c.every((v, i) => v === target[i]));
      return index > 0 ? frames[index].at : null;
    },
    { frames, rect, settled },
  );
}

test('paired synthetic panel replay', async ({ browser }, info) => {
  const results = [];
  for (const engine of ['reference', 'panel']) {
    const context = await browser.newContext({
      viewport: { width: 1000, height: 800 },
    });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(
      engine === 'reference'
        ? 'http://127.0.0.1:5398/chatview-reference.html'
        : 'http://127.0.0.1:5397/?manual',
    );
    await page.waitForFunction(() => typeof window.renderReplay === 'function');
    const log = page.locator('[data-chat-thread-root]');
    await log.evaluate((node) => {
      Object.assign(node.style, {
        flex: 'none',
        width: '720px',
        height: '540px',
        margin: 'auto',
        fontFamily: 'system-ui, sans-serif',
        fontSize: '15px',
      });
    });
    if (engine === 'reference')
      await page.getByText('Completed 2 steps', { exact: true }).click();
    const build = page.getByText('Build · 0%', { exact: true });
    await expect(build).toBeVisible();
    await log.hover();
    await page.mouse.wheel(0, -48);
    await page.waitForTimeout(200);
    await build.evaluate((e) => e.scrollIntoView({ block: 'center' }));
    await page.waitForTimeout(300);
    const rect = await log.boundingBox();
    if (!rect) throw new Error('Missing viewport');
    expect([rect.width, rect.height]).toEqual([720, 540]);
    const frames: PaintedFrame[] = [];
    const cdp = await page.context().newCDPSession(page);
    cdp.on('Page.screencastFrame', (event) => {
      if (event.metadata.timestamp === undefined)
        throw new Error('Missing compositor time');
      frames.push({ at: event.metadata.timestamp * 1000, data: event.data });
      void cdp.send('Page.screencastFrameAck', { sessionId: event.sessionId });
    });
    await cdp.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 });
    await page.waitForTimeout(150);
    const dispatched = await step(page, 30);
    const updated = page.getByText('Build · 10%', { exact: true });
    await expect(updated).toBeInViewport();
    await page.waitForTimeout(300);
    const label = await updated.boundingBox();
    if (!label) throw new Error('Tool did not render');
    const settled = (await page.screenshot()).toString('base64');
    const toolFrames = frames.splice(0);
    const trace = page.getByText('Trace 17.', { exact: true });
    await trace.evaluate((e) => e.scrollIntoView({ block: 'center' }));
    await page.waitForTimeout(300);
    const position = () => trace.evaluate((e) => e.getBoundingClientRect().top);
    const before = await position();
    frames.length = 0;
    await step(page, 31);
    await page.waitForTimeout(150);
    for (let i = 0; i < 8; i++) {
      await page.mouse.wheel(0, -24);
      await step(page, 36 + i * 6, i >= 4 ? 1 : 0, i >= 2);
      await page.waitForTimeout(90);
    }
    await page.waitForTimeout(220);
    const after = await position();
    const idleStart = frames.length;
    await step(page, 102, 1, false);
    await page.waitForTimeout(350);
    const idleDrift = (await position()) - after;
    await cdp.send('Page.stopScreencast');
    const decoder = await page.context().newPage();
    const matched = await firstMatch(decoder, toolFrames, settled, label);
    const frozenLabel = await firstMatch(
      decoder,
      toolFrames.filter((frame) => frame.at < dispatched),
      settled,
      label,
    );
    expect(frozenLabel).toBeNull();
    const paint = await paintedMotion(
      decoder,
      frames.slice(0, idleStart),
      rect,
    );
    const idle = await paintedMotion(
      decoder,
      frames.slice(Math.max(0, idleStart - 1)),
      rect,
    );
    const reversed = await paintedMotion(
      decoder,
      frames.slice(0, idleStart).reverse(),
      rect,
    );
    await writeFile(
      info.outputPath(`${engine}.json.gz`),
      gzipSync(
        JSON.stringify({
          frames,
          rect,
          idleStart,
          toolFrames,
          settled,
          label,
          dispatched,
        }),
      ),
    );
    results.push({
      engine,
      rect,
      requested: 192,
      sourceTravel: after - before,
      idleDrift,
      reverseControlPx: reversed.maxReversePx,
      toolCaptureMs: matched === null ? null : matched - dispatched,
      paint,
      idle,
      errors,
    });
    await page.context().close();
  }
  await writeFile(
    info.outputPath('panel-results.json'),
    JSON.stringify({ browser: browser.version(), results }, null, 2),
  );
  for (const result of results) {
    expect(result.errors).toEqual([]);
    if (result.engine === 'panel') {
      expect(result.toolCaptureMs).not.toBeNull();
      expect(result.toolCaptureMs).toBeGreaterThanOrEqual(0);
      expect(result.reverseControlPx).toBeGreaterThan(1);
      expect(result.paint.matchedPairs).toBeGreaterThan(0);
      expect(result.paint.unmatchedPairs).toBe(0);
      expect(result.idle.matchedPairs).toBeGreaterThan(0);
      expect(result.idle.unmatchedPairs).toBe(0);
      expect(result.idle.movingPairs).toBe(0);
      expect(result.paint.maxReversePx).toBeLessThanOrEqual(1);
      expect(
        Math.abs(result.paint.paintedTravelPx - result.requested),
      ).toBeLessThanOrEqual(1);
      expect(
        Math.abs(result.sourceTravel - result.requested),
      ).toBeLessThanOrEqual(1);
      expect(Math.abs(result.idleDrift)).toBeLessThanOrEqual(1);
    }
  }
});
