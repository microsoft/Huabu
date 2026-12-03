// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * The placement report of an Agent's write, in a running app.
 *
 * What the report says depends on a page: a node whose height follows its
 * content has no real height until one renders it. Unit tests stand a page
 * in with a subscription and a hand-written measurement; here a browser
 * shows the Space, so the heights the report waits for are the ones a page
 * really measures, and the estimate is replaced by a page really rendering.
 */

import { expect, test, type Page } from '@playwright/test';

import { agentExecute } from './agent-execute';

import type { CreateCanvasResponse, GetCanvasResponse } from '@huabu/shared';

test.use({ hasTouch: false, viewport: { width: 1600, height: 1000 } });
test.setTimeout(120_000);

const SENTENCE =
  'The canvas is memory shared by people and agents, not a log of the work. ';
/** Long enough that an auto-height Note outgrows the default 300px. */
const LONG_NOTE = Array.from(
  { length: 14 },
  (_, i) => `Paragraph ${i + 1}. ${SENTENCE}${SENTENCE}`,
).join('\n\n');
/** Long enough that a Text wraps to many lines at the default width. */
const LONG_TEXT = SENTENCE.repeat(8);

interface Placed {
  nodeId: string;
  width: number;
  height: number;
}

interface PlacementResponse {
  results: Array<{ applied: boolean; nodes?: Placed[] }>;
  overlaps?: Array<{
    nodeId: string;
    label?: string;
    overlaps: Array<{ nodeId: string; label?: string }>;
  }>;
  estimated?: string[];
  fixedHeight?: string[];
  unmeasured?: string[];
}

async function createSpace(page: Page, title: string): Promise<string> {
  const response = await page.request.post('/api/canvas', { data: { title } });
  expect(response.ok(), await response.text()).toBe(true);
  const { canvasId } = (await response.json()) as CreateCanvasResponse;
  await page.addInitScript((id) => {
    if (window !== window.top) return;
    localStorage.setItem(
      `huabu.viewport.${id}`,
      JSON.stringify({ x: 40, y: 40, zoom: 0.5 }),
    );
  }, canvasId);
  return canvasId;
}

/** Create one node as an Agent does, and return it with the report. */
async function create(
  page: Page,
  canvasId: string,
  node: Record<string, unknown>,
) {
  const response = await agentExecute(page.request, canvasId, [
    { type: 'CREATE_NODES', nodes: [node] },
  ]);
  expect(response.ok(), await response.text()).toBe(true);
  const report = (await response.json()) as PlacementResponse;
  const placed = report.results[0]?.nodes?.[0];
  if (!placed) throw new Error('The node was not created');
  return { placed, report };
}

async function storedNode(page: Page, canvasId: string, nodeId: string) {
  const response = await page.request.get(`/api/canvas/${canvasId}`);
  expect(response.ok(), await response.text()).toBe(true);
  const record = (await response.json()) as GetCanvasResponse;
  const node = (
    record.state.nodes as Array<{
      id: string;
      data?: {
        heightMode?: string;
        measuredSize?: { measuredFor?: string; height?: number };
      };
    }>
  ).find((candidate) => candidate.id === nodeId);
  if (!node) throw new Error(`Node ${nodeId} is not in the Space`);
  return node;
}

const note = (label: string, x: number, y: number) => ({
  nodeType: 'note',
  data: { label, content: `# ${label}\n\n${SENTENCE}` },
  position: { x, y },
});

const autoNote = (label: string, x: number, y: number) => ({
  nodeType: 'note',
  data: { label, content: LONG_NOTE },
  position: { x, y },
  size: { width: 400, height: 'auto' },
});

const text = (label: string, x: number, y: number) => ({
  nodeType: 'text',
  data: { label, content: LONG_TEXT },
  position: { x, y },
});

const covers = (report: PlacementResponse) =>
  (report.overlaps ?? []).map(
    (entry) =>
      `${entry.label} > ${entry.overlaps.map((other) => other.label).join(', ')}`,
  );

test('with a page on the Space, reports with the heights the page measures', async ({
  page,
}) => {
  const canvasId = await createSpace(page, 'Placement, page open');
  await page.goto(`/canvas/${canvasId}`, { waitUntil: 'domcontentloaded' });

  const diagram = await create(page, canvasId, note('Diagram', 0, 0));
  expect(covers(diagram.report)).toEqual([]);
  // The page shows what the Agent wrote: its stream of the Space is live.
  await expect(
    page.locator(`.react-flow__node[data-id="${diagram.placed.nodeId}"]`),
  ).toBeVisible({ timeout: 60_000 });

  const summary = await create(page, canvasId, note('Summary', 200, 150));
  expect(covers(summary.report)).toEqual(['Summary > Diagram']);
  const aside = await create(page, canvasId, note('Aside', 0, 500));
  expect(covers(aside.report)).toEqual([]);

  // Measured by the page: taller than the placeholder, and nothing settled.
  const plan = await create(page, canvasId, autoNote('Plan', 800, 0));
  expect(plan.placed.height).toBeGreaterThan(300);
  expect(plan.report.fixedHeight).toBeUndefined();
  expect(plan.report.unmeasured).toBeUndefined();
  expect(
    (await storedNode(page, canvasId, plan.placed.nodeId)).data?.heightMode,
  ).toBe('auto');

  const why = await create(page, canvasId, text('Why', 1300, 0));
  expect(why.placed.height).toBeGreaterThan(100);
  expect(why.report.estimated).toBeUndefined();
  expect(why.report.unmeasured).toBeUndefined();

  // Clear of the Note as written, under it once the page has measured it.
  await create(page, canvasId, note('Below', 1900, 450));
  const long = await create(page, canvasId, autoNote('Long', 1900, 0));
  expect(covers(long.report)).toEqual(['Long > Below']);
});

test('with no page on the Space, settles heights, and a page later renders what is stored', async ({
  page,
}) => {
  const canvasId = await createSpace(page, 'Placement, no page');

  const why = await create(page, canvasId, text('Why', 0, 0));
  expect(why.report.estimated).toEqual([why.placed.nodeId]);
  expect(why.placed.height).toBeGreaterThan(100);

  const plan = await create(page, canvasId, autoNote('Plan', 500, 0));
  expect(plan.report.fixedHeight).toEqual([plan.placed.nodeId]);
  expect(plan.placed.height).toBe(300);

  // Inside the estimated box of the Text, far below its one-line placeholder.
  const below = await create(page, canvasId, note('Below', 0, 100));
  expect(covers(below.report)).toEqual(['Below > Why']);

  const estimate = (await storedNode(page, canvasId, why.placed.nodeId)).data
    ?.measuredSize;
  expect(estimate?.measuredFor).toMatch(/^estimate:/);

  // A page renders the Text. Where its box differs from the estimate it
  // reports its own; either way the stored height ends up the rendered one.
  await page.goto(`/canvas/${canvasId}`, { waitUntil: 'domcontentloaded' });
  const rendered = page.locator(
    `.react-flow__node[data-id="${why.placed.nodeId}"]`,
  );
  await expect(rendered).toBeVisible({ timeout: 60_000 });
  await expect
    .poll(
      async () => {
        const stored = (await storedNode(page, canvasId, why.placed.nodeId))
          .data?.measuredSize?.height;
        const onPage = await rendered.evaluate((element) => {
          const viewport = element.closest('.react-flow__viewport');
          const zoom = viewport
            ? new DOMMatrix(getComputedStyle(viewport).transform).a
            : 1;
          return element.getBoundingClientRect().height / zoom;
        });
        return Math.abs((stored ?? 0) - onPage);
      },
      { timeout: 20_000 },
    )
    .toBeLessThanOrEqual(1);
  // The Note stays as it was settled: a page does not undo a fixed height.
  expect(
    (await storedNode(page, canvasId, plan.placed.nodeId)).data?.heightMode,
  ).toBe('fixed');
});
