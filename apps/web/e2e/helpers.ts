// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { expect, type CDPSession, type Page } from '@playwright/test';

export function themeForegroundHex(page: Page) {
  return page.evaluate(() => {
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Missing canvas context');
    context.fillStyle = getComputedStyle(document.documentElement)
      .getPropertyValue('--fg-default')
      .trim();
    context.fillRect(0, 0, 1, 1);
    return `#${[...context.getImageData(0, 0, 1, 1).data]
      .slice(0, 3)
      .map((channel) => channel.toString(16).padStart(2, '0'))
      .join('')}`;
  });
}

export async function expectSelectionToolbarOutsideSelection(page: Page) {
  const toolbar = page.locator('.selection-context-toolbar');
  await expect(toolbar).toBeVisible();
  await expect
    .poll(() =>
      toolbar.evaluate((element) => {
        const selection = window.getSelection();
        if (!selection?.rangeCount || selection.isCollapsed) return false;
        const text = selection.getRangeAt(0).getBoundingClientRect();
        const panel = element.getBoundingClientRect();
        return panel.top >= text.bottom + 7 || panel.bottom <= text.top - 7;
      }),
    )
    .toBe(true);
}

/**
 * Shared helpers for canvas gesture end-to-end tests.
 *
 * Multi-touch is issued through CDP `Input.dispatchTouchEvent` because
 * Playwright's `page.touchscreen` only supports a single tap. These
 * helpers exist so gesture tests read as intent ("pinch out", "one-finger
 * drag") rather than raw touch-point math.
 */

export interface Point {
  x: number;
  y: number;
}

export async function readScreenshotPixels(page: Page, points: Point[]) {
  const screenshot = await page.screenshot();
  return readImagePixels(
    page,
    `data:image/png;base64,${screenshot.toString('base64')}`,
    points,
  );
}

export async function readImagePixels(
  page: Page,
  dataUrl: string,
  points: Point[],
) {
  return page.evaluate(
    async ({ dataUrl, points }) => {
      const image = new Image();
      image.src = dataUrl;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('Missing screenshot context');
      context.drawImage(image, 0, 0);
      return points.map(({ x, y }) =>
        Array.from(
          context.getImageData(Math.round(x), Math.round(y), 1, 1).data,
        ),
      );
    },
    { dataUrl, points },
  );
}

/**
 * Open a brand-new canvas from the home page and wait until the React
 * Flow pane is interactive. Avoids depending on any pre-existing canvas
 * id so the suite is portable across environments.
 */
export async function openNewCanvas(page: Page): Promise<void> {
  await page.goto('/');
  const createButton = page
    .getByRole('button', { name: /New Space|Create your first Space/i })
    .first();
  await createButton.waitFor({ state: 'visible' });
  await createButton.click();
  await page.waitForURL(/\/canvas\//);
  await page.waitForSelector('.react-flow__pane');
  await page.waitForSelector('.react-flow__viewport');
}

/** Current React Flow viewport transform string (`translate(...) scale(...)`). */
export async function readViewportTransform(page: Page): Promise<string> {
  return page.evaluate(
    () =>
      (document.querySelector('.react-flow__viewport') as HTMLElement | null)
        ?.style.transform ?? '',
  );
}

/** Center of the React Flow pane in viewport (screen) coordinates. */
export async function paneCenter(page: Page): Promise<Point> {
  return page.evaluate(() => {
    const pane = document.querySelector('.react-flow__pane');
    if (!pane) throw new Error('react-flow pane not found');
    const r = pane.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
}

/** Drive a two-finger pinch centred on `center`, scaling the finger gap. */
export async function pinch(
  client: CDPSession,
  center: Point,
  fromGap: number,
  toGap: number,
  steps = 8,
): Promise<void> {
  const half = (gap: number) => gap / 2;
  await client.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [
      { x: center.x - half(fromGap), y: center.y },
      { x: center.x + half(fromGap), y: center.y },
    ],
  });
  for (let i = 1; i <= steps; i++) {
    const gap = fromGap + ((toGap - fromGap) * i) / steps;
    await client.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [
        { x: center.x - half(gap), y: center.y },
        { x: center.x + half(gap), y: center.y },
      ],
    });
  }
  await client.send('Input.dispatchTouchEvent', {
    type: 'touchEnd',
    touchPoints: [],
  });
}

/** Drive a single-finger drag from `from` by `(dx, dy)` screen pixels. */
export async function oneFingerDrag(
  client: CDPSession,
  from: Point,
  dx: number,
  dy: number,
  steps = 8,
): Promise<void> {
  await client.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: from.x, y: from.y }],
  });
  for (let i = 1; i <= steps; i++) {
    await client.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [
        { x: from.x + (dx * i) / steps, y: from.y + (dy * i) / steps },
      ],
    });
  }
  await client.send('Input.dispatchTouchEvent', {
    type: 'touchEnd',
    touchPoints: [],
  });
}

/** Single-finger tap (touch down then up at the same point, no drag). */
export async function touchTap(client: CDPSession, at: Point): Promise<void> {
  await client.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: at.x, y: at.y }],
  });
  await client.send('Input.dispatchTouchEvent', {
    type: 'touchEnd',
    touchPoints: [],
  });
}

/** Drive a single-finger drag through an ordered list of screen points. */
export async function oneFingerPath(
  client: CDPSession,
  points: Point[],
): Promise<void> {
  if (points.length === 0) return;
  await client.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: points[0].x, y: points[0].y }],
  });
  for (let i = 1; i < points.length; i++) {
    await client.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: points[i].x, y: points[i].y }],
    });
  }
  await client.send('Input.dispatchTouchEvent', {
    type: 'touchEnd',
    touchPoints: [],
  });
}

/** Parse the `scale(n)` factor out of a viewport transform string. */
export function scaleOf(transform: string): number {
  const match = /scale\(([-0-9.]+)\)/.exec(transform);
  if (!match) throw new Error(`no scale in transform: ${transform}`);
  return Number(match[1]);
}

/** Parse the `translate(x, y)` offset out of a viewport transform string. */
export function translateOf(transform: string): Point {
  const match = /translate\(([-0-9.]+)px,\s*([-0-9.]+)px\)/.exec(transform);
  if (!match) throw new Error(`no translate in transform: ${transform}`);
  return { x: Number(match[1]), y: Number(match[2]) };
}

/**
 * A title a fixture gives a node it creates is that person's title.
 *
 * Every command these helpers wrap is posted to `/api/canvas/:id/execute`,
 * which is a person's write. A page states `labelSource: 'user'` for a title
 * a person gave; a created node that carries a title and no `labelSource` is
 * read by the server as carrying a placeholder, and a `note` or `text` is then
 * named after its body. So a `CREATE_NODES` node with a non-empty `data.label`
 * and no `data.labelSource` gets `labelSource: 'user'` here. A fixture that
 * wants the server to name the node leaves the title out, or states the
 * `labelSource` it means.
 */
function withPersonTitles<T>(command: T): T {
  const create = command as { type?: unknown; nodes?: unknown };
  if (create.type !== 'CREATE_NODES' || !Array.isArray(create.nodes))
    return command;
  return {
    ...command,
    nodes: create.nodes.map((node: { data?: Record<string, unknown> }) => {
      const data = node?.data;
      if (
        !data ||
        typeof data.label !== 'string' ||
        data.label.trim().length === 0 ||
        data.labelSource !== undefined
      )
        return node;
      return { ...node, data: { ...data, labelSource: 'user' } };
    }),
  };
}

/**
 * A person's command list as edits: one edit per command (a failing command
 * does not undo the others). A created node's title is the person's
 * (`withPersonTitles`).
 */
export function editsPerCommand<T>(
  commands: readonly T[],
  basis?: string,
): { basis?: string; commands: T[] }[] {
  return commands.map((command) => ({
    ...(basis !== undefined ? { basis } : {}),
    commands: [withPersonTitles(command)],
  }));
}

/**
 * A person's batch as their page sends it: one edit per command and, as the
 * page does (`commandsForServer`), no created node selected on the server —
 * selection is a page's own view state. For fixtures that only need some
 * nodes to exist; an Agent's write goes through `agentExecute`.
 */
export function personEdits<T>(
  commands: readonly T[],
  basis?: string,
): { basis?: string; commands: T[] }[] {
  return editsPerCommand(
    commands.map((command) => {
      const create = command as { type?: unknown; nodes?: unknown };
      if (create.type !== 'CREATE_NODES' || !Array.isArray(create.nodes))
        return command;
      return {
        ...command,
        nodes: create.nodes.map((node: object) => ({
          selectOnCreate: false,
          ...node,
        })),
      };
    }),
    basis,
  );
}
