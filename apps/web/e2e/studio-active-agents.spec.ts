// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { expect, test } from '@playwright/test';

import { openNewCanvas } from './helpers';

import type * as CanvasModule from '../src/store/canvasStore';
import type * as PanelModule from '../src/store/panelStore';

test('Studio attachments retain shared references and refresh settled geometry without reopening', async ({
  page,
}) => {
  await openNewCanvas(page);
  const canvasId = page.url().split('/canvas/')[1];
  await page.goto(`/studio/${canvasId}`);
  await expect(page.locator('[data-canvas-panel="left"]')).toBeAttached();
  await page.evaluate(async () => {
    const canvasPath = '/src/store/canvasStore.ts';
    const panelPath = '/src/store/panelStore.ts';
    const [{ default: canvas }, { usePanelStore }] = await Promise.all([
      import(canvasPath) as Promise<typeof CanvasModule>,
      import(panelPath) as Promise<typeof PanelModule>,
    ]);
    canvas.setState({
      nodes: [
        {
          id: 'a',
          type: 'question',
          position: { x: 0, y: 0 },
          data: { label: 'Agent A', threadId: 'ta', lastActivityAt: 200 },
        },
        {
          id: 'b',
          type: 'question',
          position: { x: 3000, y: 0 },
          data: { label: 'Agent B', threadId: 'tb', lastActivityAt: 100 },
        },
        {
          id: 'n1',
          type: 'note',
          position: { x: 0, y: 100 },
          data: { label: 'Upper', content: 'Shared note' },
        },
        {
          id: 'n2',
          type: 'note',
          position: { x: 0, y: 200 },
          data: { label: 'Lower', content: 'Other note' },
        },
        {
          id: 'nearby',
          type: 'note',
          position: { x: 10_000, y: 0 },
          data: { label: 'Nearby candidate' },
        },
      ],
      edges: [
        { id: 'e1', source: 'a', target: 'n1' },
        { id: 'e2', source: 'n1', target: 'b' },
        { id: 'e3', source: 'a', target: 'n2' },
      ],
    });
    usePanelStore.getState().setLeftMode('topics');
    usePanelStore.getState().setLeftCollapsed(false);
  });
  const rows = page.locator('[data-topic-row]');
  const ids = () =>
    rows.evaluateAll((elements) =>
      elements.map((element) =>
        element.getAttribute('data-testid')?.replace('topic-node-', ''),
      ),
    );
  await expect.poll(ids).toEqual(['a', 'n1', 'n2', 'b', 'n1', 'nearby']);
  const agentA = page.getByTestId('topic-node-a');
  const agentFilter = page.locator('[data-layer-filter-key="question"]');
  await agentFilter.click();
  await expect(agentFilter).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(ids).toEqual(['a', 'b']);
  await expect(agentA).toHaveAttribute('aria-expanded', 'false');
  await agentA.focus();
  await page.keyboard.press('ArrowRight');
  await expect.poll(ids).toEqual(['a', 'n1', 'n2', 'b']);
  await page.getByTestId('topic-node-b').focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByTestId('topic-node-n1')).toHaveCount(2);
  await agentA.focus();
  await page.keyboard.press('ArrowLeft');
  await agentFilter.click();
  await expect(agentFilter).toBeFocused();
  await expect(agentA).toHaveAttribute('aria-expanded', 'true');
  await expect.poll(ids).toEqual(['a', 'n1', 'n2', 'b', 'n1', 'nearby']);
  await agentFilter.click();
  await expect(agentA).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByTestId('topic-node-b')).toHaveAttribute(
    'aria-expanded',
    'true',
  );
  await agentFilter.click();
  await agentA.focus();
  await page.keyboard.press('ArrowLeft');
  await expect(page.getByTestId('topic-node-n1')).toHaveCount(1);
  await page.keyboard.press('ArrowRight');
  await expect(page.getByTestId('topic-node-n1')).toHaveCount(2);
  await page.evaluate(async () => {
    const path = '/src/store/canvasStore.ts';
    const { default: canvas } = (await import(path)) as typeof CanvasModule;
    canvas.setState({
      nodes: canvas
        .getState()
        .nodes.map((node) =>
          node.id === 'n2' ? { ...node, position: { x: 0, y: 50 } } : node,
        ),
    });
  });
  await expect.poll(ids).toEqual(['a', 'n2', 'n1', 'b', 'n1', 'nearby']);
  await page.getByTestId('topic-node-b').focus();
  await page.evaluate(async () => {
    const path = '/src/store/canvasStore.ts';
    const { default: canvas } = (await import(path)) as typeof CanvasModule;
    canvas.setState({
      nodes: canvas
        .getState()
        .nodes.map((node) =>
          node.id === 'nearby' ? { ...node, position: { x: 300, y: 0 } } : node,
        ),
      edges: canvas.getState().edges.filter((edge) => edge.id !== 'e2'),
    });
  });
  await expect(page.getByTestId('topic-node-n1')).toHaveCount(1);
  await expect
    .poll(async () => {
      const agentSection = agentA.locator('..');
      return agentSection.locator('[data-testid="topic-node-nearby"]').count();
    })
    .toBe(1);
  await expect(agentA).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByTestId('topic-node-b')).not.toHaveAttribute(
    'aria-expanded',
  );
  await expect(page.getByTestId('topic-node-b')).toBeFocused();
  await page.evaluate(async () => {
    const path = '/src/store/canvasStore.ts';
    const { default: canvas } = (await import(path)) as typeof CanvasModule;
    canvas.setState({
      edges: [],
      nodes: canvas.getState().nodes.map((node) =>
        node.id === 'nearby' || node.id === 'n1'
          ? {
              ...node,
              data: {
                ...node.data,
                agentSources: [
                  {
                    threadId: node.id === 'nearby' ? 'tb' : 'ta',
                    kind: node.id === 'nearby' ? 'update' : 'create',
                    at: 1,
                  },
                ],
              },
            }
          : node,
      ),
    });
  });
  await expect(page.getByTestId('topic-node-b')).toHaveAttribute(
    'aria-expanded',
    'true',
  );
  await page.getByTestId('topic-node-b').focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByTestId('topic-node-nearby')).toBeFocused();
  await page.evaluate(async () => {
    const path = '/src/store/canvasStore.ts';
    const { default: canvas } = (await import(path)) as typeof CanvasModule;
    canvas.setState({
      nodes: canvas
        .getState()
        .nodes.map((node) =>
          node.id === 'nearby'
            ? { ...node, data: { ...node.data, agentSources: [] } }
            : node,
        ),
    });
  });
  await expect(page.getByTestId('topic-node-b')).not.toHaveAttribute(
    'aria-expanded',
  );
  await expect(page.getByTestId('topic-node-nearby')).toHaveCount(1);
  await expect(page).toHaveURL(new RegExp(`/studio/${canvasId}$`));
});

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
