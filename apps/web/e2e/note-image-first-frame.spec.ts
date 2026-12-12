// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { createHash } from 'node:crypto';

import { expect, test } from '@playwright/test';

import { openNewCanvas, personEdits } from './helpers';

import type * as PreviewActions from '../src/store/previewWorkspace/actions';

const NODE = 'note-image-first-frame';
const CARD = `[data-id="${NODE}"] .huabu-note-content-host .ProseMirror`;
const EXPANDED = '.milkdown-note-preview .ProseMirror';
const OFFSCREEN = '[data-huabu-height-measurer] .ProseMirror';
const IMAGE = 'img[alt^="fixture "]';
const FIXTURES = [
  [48, 96],
  [90, 45],
  [72, 72],
  [320, 75],
  [160, 240],
  [640, 430],
  [220, 111],
  [80, 175],
  [900, 260],
  [135, 200],
] as const;

function quantiles(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  return Object.fromEntries(
    [0.5, 0.95].map((p) => [
      `p${p * 100}`,
      Number(sorted[Math.ceil(sorted.length * p) - 1].toFixed(2)),
    ]),
  );
}

test('reserves the ten image boxes before any image response', async ({
  browser,
  page,
  baseURL,
}, testInfo) => {
  const baseline = process.env.E2E_NOTE_IMAGE_BASELINE === '1';
  const rounds = Number(process.env.E2E_NOTE_IMAGE_ROUNDS ?? '0') || 1;
  const measure = process.env.E2E_NOTE_IMAGE_ROUNDS !== undefined;
  test.setTimeout(180_000);
  await openNewCanvas(page);
  const url = page.url();
  const canvasId = new URL(url).pathname.split('/').at(-1);
  if (!canvasId) throw new Error('Missing fixture Space');
  const bodyPath = `/api/canvas/${canvasId}`;
  const encoded = await page.evaluate(
    async (dimensions) =>
      Promise.all(
        dimensions.map(async ([width, height], i) => {
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const drawing = canvas.getContext('2d');
          if (!drawing) throw new Error('Missing 2D context');
          drawing.fillStyle = `hsl(${i * 37} 70% 45%)`;
          drawing.fillRect(0, 0, width, height);
          drawing.clearRect(i, i, 12, 12);
          return canvas.toDataURL('image/png').split(',')[1];
        }),
      ),
    FIXTURES,
  );
  const keys: string[] = [];
  for (const [index, fixture] of encoded.entries()) {
    const upload = await page.request.post(`${bodyPath}/artifact/image`, {
      multipart: {
        file: {
          name: `fixture-${index}.png`,
          mimeType: 'image/png',
          buffer: Buffer.from(fixture, 'base64'),
        },
      },
    });
    expect(upload.ok(), await upload.text()).toBe(true);
    keys.push((await upload.json()).uri);
  }
  const markdown = `First frame marker\n\n${keys
    .map((key, index) => `![fixture ${index}](${key})\n\nMarker ${index + 1}`)
    .join('\n\n')}`;
  const created = await page.request.post(`${bodyPath}/execute`, {
    data: {
      edits: personEdits([
        {
          type: 'CREATE_NODES',
          nodes: [
            {
              id: NODE,
              nodeType: 'note',
              data: { label: 'Image fixture', content: markdown },
              position: { x: 100, y: 120 },
              size: { width: 470, height: 565 },
            },
          ],
        },
      ]),
    },
  });
  expect(created.ok(), await created.text()).toBe(true);

  const bodyMs: number[] = [];
  const firstFrameMs: number[] = [];
  let wireHintBytes = 0;
  let responseBytes = 0;
  const geometry: Array<{
    maxImageDelta: number;
    tailDelta: number;
    before: unknown;
    after: unknown;
  }> = [];
  const fixtureSha256 = createHash('sha256')
    .update(encoded.join('\n'))
    .digest('hex');
  const patchSize = () => ({ markdown, contentWidth: 470, canvasId });
  for (let round = measure ? -1 : 0; round < rounds; round++) {
    const context = await browser.newContext({
      ...testInfo.project.use,
      baseURL,
    });
    const tab = await context.newPage();
    const gate = Promise.withResolvers<void>();
    let held = 0;
    let bodyRequests = 0;
    tab.on('request', (request) => {
      if (
        request.method() === 'GET' &&
        new URL(request.url()).pathname === bodyPath
      )
        bodyRequests++;
    });
    try {
      await context.route(`**${bodyPath}/artifact/*.png`, async (route) => {
        held++;
        await gate.promise;
        await route.continue();
      });
      await tab.addInitScript((selector) => {
        const samples = window as Window & { noteFirstFrame?: number };
        const onFrame = () => {
          const marker = document.querySelector(`${selector} > p`);
          const box = marker?.getBoundingClientRect();
          if (
            box &&
            box.width &&
            box.height &&
            box.bottom > 0 &&
            box.top < innerHeight
          ) {
            requestAnimationFrame(() => {
              samples.noteFirstFrame = performance.now();
            });
          } else {
            requestAnimationFrame(onFrame);
          }
        };
        requestAnimationFrame(onFrame);
      }, CARD);
      const bodyResponse = tab.waitForResponse(
        (response) =>
          response.request().method() === 'GET' &&
          new URL(response.url()).pathname === bodyPath,
      );
      await tab.goto(url, { waitUntil: 'commit' });
      const response = await bodyResponse;
      const buffer = await response.body();
      const result = JSON.parse(buffer.toString()) as {
        noteImageSizes?: Record<
          string,
          Record<string, { width: number; height: number }>
        >;
      };
      const timing = response.request().timing();
      const firstFrame = await tab.waitForFunction(
        () => (window as Window & { noteFirstFrame?: number }).noteFirstFrame,
        undefined,
        { timeout: 20_000 },
      );
      if (round >= 0) {
        bodyMs.push(timing.responseEnd - timing.requestStart);
        firstFrameMs.push(await firstFrame.jsonValue());
        responseBytes = buffer.byteLength;
        wireHintBytes = result.noteImageSizes
          ? Buffer.byteLength(
              `,"noteImageSizes":${JSON.stringify(result.noteImageSizes)}`,
            )
          : 0;
      }

      const readGeometry = (selector: string) =>
        tab.locator(selector).evaluate((element, imageSelector) => {
          const origin = element.getBoundingClientRect().top;
          return {
            images: [
              ...element.querySelectorAll<HTMLImageElement>(imageSelector),
            ].map((image) => {
              const r = image.getBoundingClientRect();
              return {
                width: r.width,
                height: r.height,
                y: r.top - origin,
                complete: image.complete,
              };
            }),
            tail:
              (element.lastElementChild?.getBoundingClientRect().top ??
                origin) - origin,
          };
        }, IMAGE);
      let before = await readGeometry(CARD);
      expect(before.images).toHaveLength(10);
      expect(before.images.every((image) => !image.complete)).toBe(true);
      await expect.poll(() => held).toBe(10);
      expect(bodyRequests).toBe(1);

      const otherSurfaces = round === rounds - 1;
      if (otherSurfaces && !baseline) {
        const measured = await tab.evaluate(
          async ({ node, input }) => {
            const previewPath = '/src/store/previewWorkspace/actions.ts';
            const { openPreviewNode } = (await import(
              previewPath
            )) as typeof PreviewActions;
            openPreviewNode(node, { transient: false, focusEditor: false });
            const measurePath =
              '/src/components/Nodes/shared/height/measure/offscreenMeasurer.ts';
            const { measureNoteHeightOffscreen } = await import(measurePath);
            return await measureNoteHeightOffscreen(input);
          },
          { node: NODE, input: patchSize() },
        );
        expect(measured.provisional).toBe(false);
        for (const surface of [EXPANDED, OFFSCREEN]) {
          await expect(tab.locator(`${surface} ${IMAGE}`)).toHaveCount(10);
          const boxes = await readGeometry(surface);
          for (const [i, image] of boxes.images.entries()) {
            expect(image.complete).toBe(false);
            expect(
              Math.abs(
                image.height - (image.width * FIXTURES[i][1]) / FIXTURES[i][0],
              ),
            ).toBeLessThan(1);
          }
          before = await readGeometry(CARD);
        }
      }
      gate.resolve();
      await tab
        .locator(`${CARD} ${IMAGE}`)
        .evaluateAll((images) =>
          Promise.all(
            images.map((image) => (image as HTMLImageElement).decode()),
          ),
        );
      const after = await readGeometry(CARD);
      const maxImageDelta = Math.max(
        ...after.images.map((image, i) =>
          Math.max(
            Math.abs(image.width - before.images[i].width),
            Math.abs(image.height - before.images[i].height),
            Math.abs(image.y - before.images[i].y),
          ),
        ),
      );
      const tailDelta = Math.abs(after.tail - before.tail);
      if (baseline) {
        expect(wireHintBytes).toBe(0);
        expect(tailDelta).toBeGreaterThan(10);
      } else {
        const sizes = result.noteImageSizes?.[canvasId];
        expect(
          keys.map((key) => [sizes?.[key]?.width, sizes?.[key]?.height]),
        ).toEqual(FIXTURES);
        expect(maxImageDelta).toBeLessThan(1);
        expect(tailDelta).toBeLessThan(1);
      }
      if (round >= 0)
        geometry.push({ maxImageDelta, tailDelta, before, after });
    } finally {
      gate.resolve();
      await context.close();
    }
  }
  const evidence = {
    baseline,
    rounds,
    fixtureSha256,
    bodyMs: quantiles(bodyMs),
    firstFrameMs: quantiles(firstFrameMs),
    responseBytes,
    wireHintBytes,
    bodySamples: bodyMs,
    firstFrameSamples: firstFrameMs,
    worstGeometry: {
      maxImageDelta: Math.max(
        ...geometry.map((sample) => sample.maxImageDelta),
      ),
      tailDelta: Math.max(...geometry.map((sample) => sample.tailDelta)),
    },
    geometry,
  };
  await testInfo.attach('note-image-first-frame', {
    body: JSON.stringify(evidence, null, 2),
    contentType: 'application/json',
  });
  if (measure)
    console.log(
      JSON.stringify({ ...evidence, geometry: geometry.slice(0, 1) }),
    );
});
