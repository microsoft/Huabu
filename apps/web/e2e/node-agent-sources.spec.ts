// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  expect,
  test,
  type APIRequestContext,
  type Page,
} from '@playwright/test';

import { agentExecute, type AgentExecuteResponse } from './agent-execute';
import { editsPerCommand } from './helpers';

import type { CreateCanvasResponse } from '@huabu/shared';

/**
 * From a product back to the conversation that made it.
 *
 * Real Agent writes (`POST /api/rfs/:canvasId/execute` under a conversation)
 * against the real server, storage and Canvas Sync stream. The server names
 * the conversation on each node the write made or changed; the page shows it
 * on the selected node's toolbar, and keeps showing it after the node was
 * seen and after its change was kept.
 */

// Mouse input: the default project emulates touch for the gesture suites.
test.use({ hasTouch: false });

const MINE = 'sources-mine';
const SHARED = 'sources-shared';
const AGENT_A = 'sources-agent-a';
const AGENT_B = 'sources-agent-b';
const THREAD_A = 'thread-sources-a';
const THREAD_B = 'thread-sources-b';

async function seedSpace(request: APIRequestContext) {
  const created = await request.post('/api/canvas', {
    data: { title: 'Agent sources' },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const { canvasId } = (await created.json()) as CreateCanvasResponse;
  const note = (id: string, label: string, x: number) => ({
    id,
    nodeType: 'note',
    data: { type: 'note', label, labelSource: 'user', content: `# ${label}` },
    selectOnCreate: false,
    position: { x, y: 260 },
    size: { width: 300, height: 200 },
  });
  const agent = (id: string, label: string, threadId: string, x: number) => ({
    id,
    nodeType: 'question',
    data: {
      type: 'question',
      label,
      labelSource: 'user',
      content: label,
      threadId,
      agentBinding: { kind: 'internal' },
      agentMode: 'operate',
      status: 'done',
      viewed: true,
    },
    selectOnCreate: false,
    position: { x, y: 60 },
  });
  const seeded = await request.post(`/api/canvas/${canvasId}/execute`, {
    data: {
      edits: editsPerCommand([
        {
          type: 'CREATE_NODES',
          nodes: [
            agent(AGENT_A, 'Draft the plan', THREAD_A, 80),
            agent(AGENT_B, 'Review the plan', THREAD_B, 520),
            note(MINE, 'My own note', 80),
            note(SHARED, 'Plan', 520),
          ],
        },
      ]),
      originator: { tabId: 'e2e-agent-sources-seed' },
    },
  });
  expect(seeded.ok(), await seeded.text()).toBe(true);
  return canvasId;
}

async function openSpace(page: Page, canvasId: string) {
  await page.addInitScript(
    ({ canvasId }) => {
      if (window !== window.top) return;
      localStorage.setItem('huabu.language', 'en');
      localStorage.setItem(
        `huabu.viewport.${canvasId}`,
        JSON.stringify({ x: 0, y: 60, zoom: 1 }),
      );
      if (!localStorage.getItem('huabu-sketch-tools')) {
        localStorage.setItem(
          'huabu-sketch-tools',
          JSON.stringify({
            version: 4,
            state: {
              inputModePreference: 'mouse',
              mouseToolPreference: 'select',
            },
          }),
        );
      }
    },
    { canvasId },
  );
  await page.goto(`/canvas/${canvasId}`);
  await expect(page.locator('[data-canvas-root]')).toHaveAttribute(
    'aria-busy',
    'false',
  );
  await expect(page.locator(`[data-id="${SHARED}"]`)).toBeVisible();
}

async function contentRevision(
  request: APIRequestContext,
  canvasId: string,
  nodeId: string,
) {
  const response = await request.post(`/api/rfs/${canvasId}/query`, {
    headers: {
      Authorization: `Bearer ${process.env.HUABU_CONNECTION_TOKEN}`,
    },
    data: { type: 'INSPECT_NODES', ids: [nodeId] },
  });
  expect(response.ok(), await response.text()).toBe(true);
  const body = (await response.json()) as {
    result: { nodes: { rev?: string; agentSources?: unknown }[] };
  };
  return body.result.nodes[0];
}

async function agentRewrites(
  request: APIRequestContext,
  canvasId: string,
  threadId: string,
  content: string,
) {
  const { rev } = await contentRevision(request, canvasId, SHARED);
  const response = await agentExecute(
    request,
    canvasId,
    [
      {
        type: 'MERGE_NODE_DATA',
        patches: [{ nodeId: SHARED, expectRev: rev, patch: { content } }],
      },
    ],
    { threadId },
  );
  expect(response.ok(), await response.text()).toBe(true);
  const body = (await response.json()) as AgentExecuteResponse;
  expect(body.results[0]?.applied, JSON.stringify(body.results)).toBe(true);
}

const node = (page: Page, id: string) =>
  page.locator(`.react-flow__node[data-id="${id}"]`);
const source = (page: Page) => page.locator('[data-agent-source]');
const count = (page: Page) => page.locator('[data-agent-source-count]');
const dot = (page: Page, id: string) =>
  page.locator(`[data-unseen-mark="${id}"]`);

test('a product leads back to the conversations that made it', async ({
  page,
  request,
}) => {
  const canvasId = await seedSpace(request);
  await openSpace(page, canvasId);

  // A node no Agent touched has nothing more on its toolbar.
  await node(page, MINE).click();
  await expect(page.locator('.node-floating-toolbar')).toBeVisible();
  await expect(source(page)).toHaveCount(0);

  // One conversation changes the note: an unseen dot, and on selection the
  // conversation's Agent on the toolbar.
  await agentRewrites(request, canvasId, THREAD_A, '# Plan\n\nFirst draft.');
  await expect(dot(page, SHARED)).toBeVisible();
  await node(page, SHARED).click();
  await expect(source(page)).toHaveAttribute('data-agent-source', THREAD_A);
  await expect(count(page)).toHaveCount(0);
  // Hovering the avatar names the conversation and says nothing more.
  await source(page).hover();
  await expect(page.getByRole('tooltip')).toHaveText('Draft the plan');
  // What it does is in its accessible name, not in the tooltip.
  await expect(source(page)).toHaveAttribute(
    'aria-label',
    'Open conversation: Draft the plan',
  );
  // Coming to the node is seeing it: the dot goes, the way back stays.
  await expect(dot(page, SHARED)).toHaveCount(0);

  // A second conversation changes it: the latest leads, and a badge with their number lists all.
  await page
    .locator('.react-flow__pane')
    .click({ position: { x: 900, y: 600 } });
  await agentRewrites(request, canvasId, THREAD_B, '# Plan\n\nReviewed.');
  await node(page, SHARED).click();
  await expect(source(page)).toHaveAttribute('data-agent-source', THREAD_B);
  await expect(count(page)).toHaveText('2');
  await count(page).click();
  const rows = page.getByRole('menuitem');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText('Review the plan');
  await expect(rows.nth(1)).toContainText('Draft the plan');
  await page.keyboard.press('Escape');

  // A change that arrives while the person is on the node is new to them:
  // its dot shows, and goes when they move on.
  await agentRewrites(request, canvasId, THREAD_A, '# Plan\n\nSecond draft.');
  await expect(dot(page, SHARED)).toBeVisible();
  await expect(source(page)).toHaveAttribute('data-agent-source', THREAD_A);
  // The page notes what is on the selected node a moment after it arrives;
  // a person who left sooner than that has not seen it.
  await page.waitForTimeout(400);
  await page
    .locator('.react-flow__pane')
    .click({ position: { x: 900, y: 600 } });
  await expect(dot(page, SHARED)).toHaveCount(0);
  await agentRewrites(request, canvasId, THREAD_B, '# Plan\n\nReviewed.');
  await node(page, SHARED).click();

  // Other Agents read the same from the node.
  const inspected = await contentRevision(request, canvasId, SHARED);
  expect(inspected.agentSources).toMatchObject([
    { threadId: THREAD_B, kind: 'update', agentNodeId: AGENT_B },
    { threadId: THREAD_A, kind: 'update', agentNodeId: AGENT_A },
  ]);

  // It survives a reload, where the review records play no part.
  await page.reload();
  await expect(page.locator('[data-canvas-root]')).toHaveAttribute(
    'aria-busy',
    'false',
  );
  await node(page, SHARED).click();
  await expect(source(page)).toHaveAttribute('data-agent-source', THREAD_B);
  await expect(count(page)).toHaveText('2');

  // One click opens the conversation that touched it last.
  await source(page).click();
  await expect(node(page, AGENT_B)).toContainText('Conversation open');
  const keepAll = page.getByRole('button', { name: 'Keep all' });
  await expect(keepAll).toBeVisible();

  // Keeping the change deletes its review record; the way back remains.
  await keepAll.click();
  await expect(keepAll).toHaveCount(0);
  await node(page, SHARED).click();
  await expect(source(page)).toHaveAttribute('data-agent-source', THREAD_B);
  await expect(count(page)).toHaveText('2');
});

test('opening from a product lands on the turn that made it', async ({
  page,
  request,
}) => {
  const canvasId = await seedSpace(request);
  // The server names the turn when the conversation has a history; these
  // conversations are only named, so the source is written as the server
  // would have written it and the history is answered here.
  const stamped = await request.post(`/api/canvas/${canvasId}/execute`, {
    data: {
      edits: editsPerCommand([
        {
          type: 'MERGE_NODE_DATA',
          patches: [
            {
              nodeId: SHARED,
              patch: {
                agentSources: [
                  {
                    threadId: THREAD_B,
                    kind: 'update',
                    at: Date.now(),
                    turn: 'turn-1',
                  },
                ],
              },
            },
          ],
        },
      ]),
      originator: { tabId: 'e2e-agent-sources-seed' },
    },
  });
  expect(stamped.ok(), await stamped.text()).toBe(true);

  const turn = (index: number) => ({
    id: `turn-${index}`,
    messages: [
      { role: 'user', content: `Question ${index}` },
      {
        role: 'assistant',
        parts: [
          {
            kind: 'text',
            text: `## Answer ${index}\n\n${'A paragraph long enough to fill the panel. '.repeat(30)}`,
          },
        ],
      },
    ],
  });
  // Two pages: the newest holds turns 4 to 6, the older one turns 0 to 3,
  // so the turn asked for has to be read back for.
  await page.route(`**/api/agent/history/${THREAD_B}/page?**`, (route) => {
    const older = new URL(route.request().url()).searchParams.has('before');
    return route.fulfill({
      json: older
        ? { threadId: THREAD_B, turns: [0, 1, 2, 3].map(turn), hasMore: false }
        : {
            threadId: THREAD_B,
            turns: [4, 5, 6].map(turn),
            before: 'older',
            hasMore: true,
          },
    });
  });
  await openSpace(page, canvasId);

  await node(page, SHARED).click();
  await source(page).click();

  const opened = page.locator('[data-chat-opened-turn]');
  await expect(opened.first()).toHaveAttribute(
    'data-chat-message-id',
    'turn-1:0',
  );
  await expect(opened.first()).toBeInViewport();
  await expect(opened.first()).toContainText('Question 1');
  // The mark is for the moment of arriving.
  await expect(opened).toHaveCount(0);
});
