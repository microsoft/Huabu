// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { expect, test } from '@playwright/test';

import { openNewCanvas } from './helpers';

import type * as CanvasModule from '../src/store/canvasStore';
import type * as PanelModule from '../src/store/panelStore';

for (const width of [1280, 390]) {
  test(`Studio Active and Spaces scroll independently at ${width}px`, async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await openNewCanvas(page);
    const canvasId = page.url().split('/canvas/')[1];
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`/studio/${canvasId}`);
    await expect(page.locator('[data-canvas-panel="left"]')).toBeAttached({
      timeout: 30_000,
    });
    await page.evaluate(async () => {
      const canvasPath = '/src/store/canvasStore.ts';
      const panelPath = '/src/store/panelStore.ts';
      const [{ default: canvas }, { usePanelStore }] = await Promise.all([
        import(canvasPath) as Promise<typeof CanvasModule>,
        import(panelPath) as Promise<typeof PanelModule>,
      ]);
      canvas.setState({
        nodes: Array.from({ length: 40 }, (_, index) => ({
          id: `agent-${index}`,
          type: 'question',
          position: { x: 0, y: index * 100 },
          data: {
            label: `Running Agent ${index}`,
            threadId: `thread-${index}`,
            status: 'running',
            lastActivityAt: index + 1,
          },
        })),
        edges: [],
      });
      usePanelStore.getState().setLeftMode('topics');
      usePanelStore.getState().setLeftCollapsed(false);
    });

    const panel = page.getByTestId('canvas-topics-panel');
    const active = page.getByTestId('studio-active-agents');
    const activeTree = active.getByRole('tree');
    const spacesTree = panel.getByRole('tree', { name: 'Topics', exact: true });
    await expect(active).toBeVisible();
    await expect(activeTree.getByRole('treeitem')).toHaveCount(40);
    const panelBounds = await panel.boundingBox();
    const activeBounds = await active.boundingBox();
    expect(panelBounds).not.toBeNull();
    expect(activeBounds).not.toBeNull();
    expect(activeBounds!.height).toBeLessThanOrEqual(
      panelBounds!.height * 0.4 + 1,
    );
    expect(
      await activeTree.evaluate((el) => el.scrollHeight > el.clientHeight),
    ).toBe(true);
    expect(
      await spacesTree.evaluate((el) => el.scrollHeight > el.clientHeight),
    ).toBe(true);

    await spacesTree.evaluate((el) => {
      el.scrollTop = 200;
    });
    expect(await spacesTree.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    expect(await activeTree.evaluate((el) => el.scrollTop)).toBe(0);
    expect((await active.boundingBox())!.y).toBeCloseTo(activeBounds!.y, 0);
    await activeTree.evaluate((el) => {
      el.scrollTop = 100;
    });
    expect(await activeTree.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    expect(await spacesTree.evaluate((el) => el.scrollTop)).toBe(200);

    const spacesHeight = (await spacesTree.boundingBox())!.height;
    await active.getByRole('button', { name: /^Active/ }).click();
    await expect(activeTree).toBeHidden();
    expect((await spacesTree.boundingBox())!.height).toBeGreaterThan(
      spacesHeight,
    );
    await expect(spacesTree).toBeVisible();
  });
}
