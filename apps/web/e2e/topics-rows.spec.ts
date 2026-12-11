// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { expect, test, type Page } from '@playwright/test';

import { openNewCanvas, personEdits } from './helpers';

import type { GetCanvasResponse } from '@huabu/shared';

/**
 * A node row of the Topics panel behaves like its row in Layers: a click opens
 * a transient Preview, a double-click keeps it (and no longer renames), and F2
 * on the focused row renames the node.
 */
async function openWithNote(page: Page): Promise<string | undefined> {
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
              nodeType: 'note',
              data: { label: 'Topic note', content: 'Body' },
              position: { x: 3000, y: 3000 },
              size: { width: 400, height: 200 },
            },
          ],
        },
      ]),
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
  await page
    .getByRole('button', { name: 'Show layers panel', exact: true })
    .click();
  return canvasId;
}

const transientTabs = (page: Page) =>
  page.locator('[data-preview-tab-id].italic').count();

test('a Topics node row keeps its Preview on a double-click and renames on F2', async ({
  page,
}) => {
  const canvasId = await openWithNote(page);
  await page
    .getByLabel('Sidebar views')
    .getByText('Topics', { exact: true })
    .click();
  const row = page.locator('[data-testid^="topic-node-"]').first();
  await expect(row).toContainText('Topic note');

  // A click opens a transient Preview (italic title) and leaves focus on the
  // row, even for a Note whose editor a Preview would otherwise focus.
  await row.click();
  await expect.poll(() => transientTabs(page)).toBeGreaterThan(0);
  await expect(row).toBeFocused();

  // A double-click keeps it, and does not start a rename.
  await row.dblclick();
  await expect.poll(() => transientTabs(page)).toBe(0);
  await expect(row.getByRole('textbox')).toHaveCount(0);

  // Click, then F2 from the keyboard: the mouse path to a rename.
  await row.click();
  await expect(row).toBeFocused();
  await page.keyboard.press('F2');
  const editor = row.getByRole('textbox');
  await expect(editor).toBeVisible();
  await editor.fill('Renamed in Topics');
  await editor.press('Enter');
  await expect(row).toContainText('Renamed in Topics');
  await expect
    .poll(async () => {
      const record = (await (
        await page.request.get(`/api/canvas/${canvasId}`)
      ).json()) as GetCanvasResponse;
      return record.state.nodes.find((node) => node.type === 'note')?.data
        .label;
    })
    .toBe('Renamed in Topics');
});

test('a Layers node row keeps its Preview on a double-click and renames on click then F2', async ({
  page,
}) => {
  await openWithNote(page);
  const row = page
    .getByRole('tree', { name: 'Layers' })
    .getByRole('treeitem')
    .first();
  await expect(row).toContainText('Topic note');

  await row.click();
  await expect.poll(() => transientTabs(page)).toBeGreaterThan(0);
  await expect(row).toBeFocused();

  await row.dblclick();
  await expect.poll(() => transientTabs(page)).toBe(0);
  await expect(row.getByRole('textbox')).toHaveCount(0);

  // Click, then F2 from the keyboard.
  await row.click();
  await page.keyboard.press('F2');
  await expect(row.getByRole('textbox')).toBeVisible();
});

for (const panel of ['Layers', 'Topics'] as const) {
  test(`a ${panel} row opens its menu on right-click and renames from it`, async ({
    page,
  }) => {
    const canvasId = await openWithNote(page);
    if (panel === 'Topics') {
      await page
        .getByLabel('Sidebar views')
        .getByText('Topics', { exact: true })
        .click();
    }
    const row =
      panel === 'Topics'
        ? page.locator('[data-testid^="topic-node-"]').first()
        : page
            .getByRole('tree', { name: 'Layers' })
            .getByRole('treeitem')
            .first();
    await expect(row).toContainText('Topic note');

    await row.click({ button: 'right' });
    const menu = page.getByRole('menu');
    await expect(menu.getByRole('menuitem')).toContainText([
      'Open and keep',
      'Open to the side',
      'Download',
      'Copy link',
      'Rename',
      'Collect into child Space',
      'Move to another Space',
      'Delete',
    ]);

    await menu.getByRole('menuitem', { name: /^Rename/ }).click();
    const editor = row.getByRole('textbox');
    await expect(editor).toBeVisible();
    await editor.fill(`Renamed from ${panel} menu`);
    await editor.press('Enter');
    await expect(row).toContainText(`Renamed from ${panel} menu`);
    await expect
      .poll(async () => {
        const record = (await (
          await page.request.get(`/api/canvas/${canvasId}`)
        ).json()) as GetCanvasResponse;
        return record.state.nodes.find((node) => node.type === 'note')?.data
          .label;
      })
      .toBe(`Renamed from ${panel} menu`);
  });
}

test('the Topics tree takes arrow keys and Enter', async ({ page }) => {
  await openWithNote(page);
  await page
    .getByLabel('Sidebar views')
    .getByText('Topics', { exact: true })
    .click();
  const tree = page.getByRole('tree', { name: 'Topics' });
  const header = tree.getByRole('treeitem').first();
  await header.focus();
  await page.keyboard.press('ArrowDown');
  const row = page.locator('[data-testid^="topic-node-"]').first();
  await expect(row).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(header).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(row).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(() => transientTabs(page)).toBeGreaterThan(0);
});

test('switching between Layers and Topics does not move the search box', async ({
  page,
}) => {
  await openWithNote(page);
  // Measured against the sidebar's own tab strip, since a narrow window
  // slides the whole sidebar in.
  const box = async () => {
    const search = await page
      .getByRole('textbox', { name: 'Search this Space' })
      .boundingBox();
    const tabs = await page.getByLabel('Sidebar views').boundingBox();
    if (!search || !tabs) throw new Error('not laid out');
    return {
      left: search.x - tabs.x,
      top: search.y - tabs.y,
      width: search.width,
      height: search.height,
    };
  };
  // Let any slide-in settle before reading a position.
  const settled = async () => {
    let previous = await box();
    for (let i = 0; i < 20; i += 1) {
      await page.waitForTimeout(100);
      const next = await box();
      if (JSON.stringify(next) === JSON.stringify(previous)) return next;
      previous = next;
    }
    return previous;
  };
  await expect(page.getByLabel('Sidebar views')).toBeVisible();
  const layers = await settled();
  await page
    .getByLabel('Sidebar views')
    .getByText('Topics', { exact: true })
    .click();
  await expect(page.getByRole('tree', { name: 'Topics' })).toBeVisible();
  expect(await settled()).toEqual(layers);
});
