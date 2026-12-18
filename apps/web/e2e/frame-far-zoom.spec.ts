// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { expect, test, type Page } from '@playwright/test';

import type * as HistoryModule from '../src/store/canvasHistoryManager';
import type * as StoreModule from '../src/store/canvasStore';
import type * as FlowModule from '@xyflow/react';
import type * as ReactModule from 'react';
import type * as DomModule from 'react-dom/client';

declare global {
  interface Window {
    frameZoomFixture: {
      rf: FlowModule.ReactFlowInstance;
      snapshot: () => unknown;
    };
  }
}

async function mountFrames(
  page: Page,
  {
    nested = false,
    narrow = false,
    narrowHeight = 728,
    narrowChildCount = 1,
    regionTitle = '研究资料与工作笔记',
    contentSize = { width: 400, height: 320 },
    contentY = 64,
    innerSize = { width: 800, height: 600 },
    structure = false,
    accent = 'teal',
    question = false,
    questionFont = 24,
    initialZoom = 0.3,
    conversation = false,
    onlyRenderVisibleElements = false,
  } = {},
) {
  const writes: string[] = [];
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/api/**', async (route) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(route.request().method())) {
      writes.push(`${route.request().method()} ${route.request().url()}`);
      await route.fulfill({
        status: 409,
        json: { error: 'Read-only fixture' },
      });
    } else await route.continue();
  });
  await page.goto('/playground/design');
  await page.evaluate(
    async ({
      nested,
      narrow,
      narrowHeight,
      narrowChildCount,
      regionTitle,
      contentSize,
      contentY,
      innerSize,
      structure,
      accent,
      question,
      questionFont,
      initialZoom,
      conversation,
      onlyRenderVisibleElements,
    }) => {
      const reactPath = '/node_modules/.vite/deps/react.js';
      const domPath = '/node_modules/.vite/deps/react-dom_client.js';
      const storePath = '/src/store/canvasStore.ts';
      const historyPath = '/src/store/canvasHistoryManager.ts';
      const framePath = '/src/components/Nodes/frame/FrameNode.tsx';
      const notePath = '/src/components/Nodes/note/NoteNode.tsx';
      const officePath = '/src/components/Nodes/office/OfficeNode.tsx';
      const textPath = '/src/components/Nodes/text/TextNode.tsx';
      const questionPath = '/src/components/Nodes/question/QuestionNode.tsx';
      const edgePath = '/src/components/Panels/Canvas/edges/LabelledEdge.tsx';
      const zoomPath = '/src/components/Nodes/frame/FrameZoomContext.tsx';
      const overhangPath =
        '/src/components/Nodes/frame/FrameTitleOverhangs.tsx';
      const cssPath = '/node_modules/@xyflow/react/dist/style.css';
      await import(cssPath);
      const { createElement: h } = (await import(reactPath))
        .default as typeof ReactModule;
      const { createRoot } = (await import(domPath))
        .default as typeof DomModule;
      const { default: store } = (await import(
        storePath
      )) as typeof StoreModule;
      const { canvasHistoryManager: history, createSnapshot } = (await import(
        historyPath
      )) as typeof HistoryModule;
      const { FrameNode } = await import(framePath);
      const { NoteNode } = await import(notePath);
      const { OfficeNode } = await import(officePath);
      const { TextNode } = await import(textPath);
      const { QuestionNode } = await import(questionPath);
      const { LabelledEdge } = await import(edgePath);
      const { FrameZoomProvider, FrameZoomController } = await import(zoomPath);
      const FrameTitleOverhangs = onlyRenderVisibleElements
        ? (await import(overhangPath)).FrameTitleOverhangs
        : null;
      const flowPath = performance
        .getEntriesByType('resource')
        .map((entry) => entry.name)
        .find((url) => url.includes('/@xyflow_react.js?v='));
      if (!flowPath) throw new Error('Missing React Flow module');
      const { ReactFlow } = (await import(flowPath)) as typeof FlowModule;
      const makeNode = (
        id: string,
        type: string,
        width: number,
        height: number,
        x: number,
        y: number,
        parentId?: string,
      ): FlowModule.Node => ({
        id,
        type,
        parentId,
        position: { x, y },
        style: { width, height },
        zIndex: parentId ? 21 : id === 'empty' ? 22 : 20,
        data: {
          label: id === 'outer' ? regionTitle : id,
          sizing: 'manual',
          layoutMode: 'free',
          style: { accent },
          ...(type === 'note'
            ? { content: `# ${id}\n\nExisting body text.`, heightMode: 'fixed' }
            : {}),
          ...(type === 'office'
            ? { format: 'docx', src: '', summary: 'Existing summary' }
            : {}),
        },
      });
      const nodes = narrow
        ? [
            makeNode('outer', 'frame', 440, narrowHeight, 0, 0),
            makeNode('note', 'note', 400, 644, 20, 64, 'outer'),
          ]
        : nested
          ? [
              makeNode('outer', 'frame', 1800, 1000, 0, 0),
              makeNode(
                'inner',
                'frame',
                innerSize.width,
                innerSize.height,
                20,
                64,
                'outer',
              ),
              // Production z is depth-first, so a child is above its parent.
              {
                ...makeNode('leaf', 'note', 200, 200, 20, 64, 'inner'),
                zIndex: 22,
              },
            ]
          : [
              makeNode('outer', 'frame', 1400, 700, 0, 0),
              makeNode(
                'note',
                'note',
                contentSize.width,
                contentSize.height,
                20,
                contentY,
                'outer',
              ),
              makeNode('office', 'office', 200, 200, 600, 300, 'outer'),
              makeNode('empty', 'frame', 400, 300, 1500, 0),
            ];
      if (narrow) {
        for (let index = 1; index < narrowChildCount; index++) {
          nodes.push(
            makeNode(`extra-${index}`, 'text', 60, 20, 20, 64, 'outer'),
          );
        }
      }
      if (structure) {
        nodes.push(makeNode('text', 'text', 300, 100, 450, 64, 'outer'));
        nodes.push(makeNode('other', 'frame', 1000, 700, 2000, 0));
        nodes.push(makeNode('other-note', 'note', 400, 320, 20, 64, 'other'));
      }
      if (question) {
        const questionNode = makeNode(
          'question',
          'question',
          440,
          180,
          750,
          64,
          'outer',
        );
        if (conversation) {
          questionNode.data = {
            ...questionNode.data,
            status: 'running',
            threadId: 'e2e-takeover-thread',
            agentBinding: { kind: 'internal' },
            content: 'Existing question',
          };
        }
        if (questionFont !== 24) {
          questionNode.data = {
            ...questionNode.data,
            style: { fontSize: questionFont },
          };
        }
        nodes.push(questionNode);
      }
      const edges: FlowModule.Edge[] =
        nested || narrow
          ? []
          : [
              {
                id: 'edge',
                source: 'note',
                target: 'office',
                sourceHandle: 'right-source',
                targetHandle: 'left-target',
              },
            ];
      if (structure) {
        edges.push(
          {
            id: 'text-edge',
            type: 'labelled',
            source: 'text',
            target: 'note',
            data: { edgeStyle: { label: 'Internal relation' } },
          },
          {
            id: 'cross-edge',
            type: 'labelled',
            source: 'note',
            target: 'other-note',
            data: { edgeStyle: { label: 'Cross region' } },
          },
        );
      }
      store.setState({ isLoading: true });
      store.setState({ canvasId: 'e2e-frame-zoom-memory', nodes, edges });
      history.activate('e2e-frame-zoom-memory', true);
      history.takeSnapshot(nodes, edges);
      const host = document.createElement('div');
      host.id = 'frame-zoom-fixture';
      host.className = 'bg-bg-default';
      host.style.cssText = 'position:fixed;inset:0;z-index:99999';
      document.body.append(host);
      function Fixture() {
        const liveNodes = store((state) => state.nodes);
        return h(
          FrameZoomProvider,
          null,
          h(
            ReactFlow,
            {
              nodes: liveNodes,
              edges,
              nodeTypes: {
                frame: FrameNode,
                note: NoteNode,
                office: OfficeNode,
                text: TextNode,
                question: QuestionNode,
              },
              edgeTypes: { labelled: LabelledEdge },
              onNodesChange: store.getState().onNodesChange,
              defaultViewport: { x: 60, y: 60, zoom: initialZoom },
              minZoom: 0.02,
              maxZoom: 2,
              onlyRenderVisibleElements,
              zIndexMode: 'manual',
              elevateNodesOnSelect: false,
              onInit: (rf: FlowModule.ReactFlowInstance) => {
                window.frameZoomFixture = {
                  rf,
                  snapshot: () => ({
                    nodes: createSnapshot(
                      store.getState().nodes,
                      store.getState().edges,
                    ),
                    canUndo: history.canUndo,
                    canRedo: history.canRedo,
                  }),
                };
              },
            },
            h(FrameZoomController),
            FrameTitleOverhangs && h(FrameTitleOverhangs),
          ),
        );
      }
      createRoot(host).render(h(Fixture));
    },
    {
      nested,
      narrow,
      narrowHeight,
      narrowChildCount,
      regionTitle,
      contentSize,
      contentY,
      innerSize,
      structure,
      accent,
      question,
      questionFont,
      initialZoom,
      conversation,
      onlyRenderVisibleElements,
    },
  );
  await expect(
    page.locator('#frame-zoom-fixture [data-frame-header]').first(),
  ).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(() =>
        window.frameZoomFixture.rf
          .getNodes()
          .every((node) => !!node.measured?.width),
      ),
    )
    .toBe(true);
  const snapshot = await page.evaluate(() =>
    window.frameZoomFixture.snapshot(),
  );
  return { writes, errors, snapshot };
}

const shell = (page: Page, id: string) =>
  page
    .locator(
      `#frame-zoom-fixture .react-flow__node[data-id="${id}"] .semantic-lod-node`,
    )
    .first();
const region = (page: Page, id: string) =>
  page.locator(`#frame-zoom-fixture [data-frame-region-owner="${id}"]`);
const frameTitle = (page: Page, id: string) =>
  page.locator(
    `#frame-zoom-fixture .react-flow__node[data-id="${id}"] [data-frame-header] input`,
  );
async function zoomTo(page: Page, zoom: number) {
  await page.evaluate(async (zoom) => {
    await window.frameZoomFixture.rf.setViewport({ x: 60, y: 60, zoom });
  }, zoom);
}

test('keeps the Frame title readable before region takeover', async ({
  page,
}) => {
  const audit = await mountFrames(page, { regionTitle: 'Project notes' });
  const headerTitle = frameTitle(page, 'outer');
  const emptyTitle = frameTitle(page, 'empty');
  const owner = region(page, 'outer');
  const child = shell(page, 'note');

  for (const zoom of [0.2, 0.15]) {
    await zoomTo(page, zoom);
    await expect(owner).toHaveCount(0);
    await expect(child.locator('[data-study-title]')).toBeVisible();
    await expect(child.locator('[data-study-label]')).toHaveCSS('opacity', '1');
    for (const title of [headerTitle, emptyTitle]) {
      await expect(title).toBeVisible();
      await expect
        .poll(() =>
          title.evaluate((input) => {
            let scaleY = 1;
            for (let el: Element | null = input; el; el = el.parentElement) {
              const { transform } = getComputedStyle(el);
              if (transform === 'none') continue;
              const matrix = new DOMMatrixReadOnly(transform);
              scaleY *= Math.hypot(matrix.m21, matrix.m22);
            }
            const screenFont =
              parseFloat(getComputedStyle(input).fontSize) * scaleY;
            return Math.round(screenFont * 100) / 100;
          }),
        )
        .toBeGreaterThanOrEqual(12);
    }
    await expect
      .poll(async () => {
        const [titleBox, childBox] = await Promise.all([
          headerTitle.boundingBox(),
          child.boundingBox(),
        ]);
        return titleBox && childBox
          ? titleBox.y + titleBox.height - childBox.y
          : Infinity;
      })
      .toBeLessThanOrEqual(0.5);
  }

  await headerTitle.click();
  await expect(headerTitle).toBeEditable();
  await headerTitle.fill('Temporary title');
  await headerTitle.press('Escape');
  await expect(headerTitle).toHaveValue('Project notes');
  await expect(headerTitle).not.toBeEditable();

  await zoomTo(page, 0.09);
  await expect(owner.locator('[data-frame-region-title]')).toHaveText(
    'Project notes',
  );
  await expect(headerTitle).toBeHidden();

  await zoomTo(page, 1);
  await expect(owner).toHaveCount(0);
  await expect(headerTitle).toBeVisible();
  await expect(headerTitle).toHaveCSS('font-size', '24px');
  expect(await page.evaluate(() => window.frameZoomFixture.snapshot())).toEqual(
    audit.snapshot,
  );
  expect(audit.writes).toEqual([]);
  expect(audit.errors).toEqual([]);
});

test('clears an authored Manual Frame child below its enlarged title', async ({
  page,
}) => {
  await mountFrames(page, { regionTitle: 'Project notes', contentY: 50 });
  await zoomTo(page, 0.2);
  const title = frameTitle(page, 'outer');
  const child = shell(page, 'note');
  await expect(title).toBeVisible();
  await expect(child.locator('[data-study-title]')).toBeVisible();
  await expect
    .poll(async () => {
      const [titleBox, childBox] = await Promise.all([
        title.boundingBox(),
        child.boundingBox(),
      ]);
      return titleBox && childBox
        ? titleBox.y + titleBox.height - childBox.y
        : Infinity;
    })
    .toBeLessThanOrEqual(0.5);
  expect(
    await page.evaluate(
      () => window.frameZoomFixture.rf.getNode('note')?.position.y,
    ),
  ).toBe(50);
});

test('retains an empty Frame title while its body is below the viewport', async ({
  page,
}) => {
  const audit = await mountFrames(page, { onlyRenderVisibleElements: true });
  await zoomTo(page, 0.05);
  const body = page.locator(
    '#frame-zoom-fixture .react-flow__node[data-id="empty"]',
  );
  const title = frameTitle(page, 'empty');
  const overhang = page
    .locator('#frame-zoom-fixture [data-frame-title-overhang]')
    .getByText('empty', { exact: true });
  await expect(body).toBeInViewport();
  await expect(title).toBeInViewport();

  const panBelowViewport = (offset: number) =>
    page.evaluate(async (offset) => {
      const canvas = document.querySelector('#frame-zoom-fixture');
      if (!canvas) throw new Error('Missing Frame fixture');
      const { bottom } = canvas.getBoundingClientRect();
      await window.frameZoomFixture.rf.setViewport({
        x: 60,
        y: bottom + offset,
        zoom: 0.05,
      });
    }, offset);
  await panBelowViewport(2);
  await expect(body).toHaveCount(0);
  await expect(title).toHaveCount(0);
  await expect(overhang).toBeInViewport();
  await panBelowViewport(30);
  await expect(body).toHaveCount(0);
  await expect(overhang).toHaveCount(0);

  await zoomTo(page, 0.05);
  await expect(body).toBeInViewport();
  await expect(overhang).toHaveCount(0);
  await expect(title).toHaveCount(1);
  await expect(title).toBeInViewport();
  await title.click();
  await expect(title).toBeEditable();
  await title.fill('Temporary title');
  await title.press('Escape');
  await expect(title).toHaveValue('empty');
  expect(await page.evaluate(() => window.frameZoomFixture.snapshot())).toEqual(
    audit.snapshot,
  );
  expect(audit.writes).toEqual([]);
  expect(audit.errors).toEqual([]);
});

test('neutral Frame count uses the existing opaque hover surface in both themes', async ({
  page,
}) => {
  const audit = await mountFrames(page, {
    accent: 'white',
    regionTitle: 'Project notes',
  });
  await zoomTo(page, 0.09);
  const count = region(page, 'outer').locator('[data-frame-region-count]');
  await expect(count).toBeVisible();
  for (const dark of [false, true]) {
    await page.evaluate(
      (dark) => document.documentElement.classList.toggle('dark', dark),
      dark,
    );
    const colors = await count.evaluate((el) => {
      const probe = document.createElement('span');
      probe.style.cssText = 'background:var(--bg-hover);color:var(--fg-muted)';
      el.after(probe);
      const expected = getComputedStyle(probe);
      const actual = getComputedStyle(el);
      const result = {
        background: actual.backgroundColor,
        color: actual.color,
        expectedBackground: expected.backgroundColor,
        expectedColor: expected.color,
      };
      probe.remove();
      return result;
    });
    expect(colors.background).toBe(colors.expectedBackground);
    expect(colors.color).toBe(colors.expectedColor);
    await expect(count).toHaveCSS('opacity', '1');
    await page.screenshot({
      path: test.info().outputPath(`frame-${dark ? 'dark' : 'light'}.png`),
      clip: { x: 40, y: 40, width: 220, height: 110 },
    });
  }
  expect(await page.evaluate(() => window.frameZoomFixture.snapshot())).toEqual(
    audit.snapshot,
  );
  expect(audit.writes).toEqual([]);
  expect(audit.errors).toEqual([]);
});

for (const contentSize of [
  { width: 100, height: 80 },
  { width: 1000, height: 600 },
]) {
  test(`Frame takeover uses scale for ${contentSize.width}px content and preserves the node-title stage`, async ({
    page,
  }) => {
    const audit = await mountFrames(page, { contentSize });
    await zoomTo(page, 0.19);
    await expect(region(page, 'outer')).toHaveCount(0);
    await expect(shell(page, 'office').locator('[data-study-label]')).toHaveCSS(
      'opacity',
      '1',
    );
    await zoomTo(page, 0.12);
    await expect(region(page, 'outer')).toHaveCount(0);
    await zoomTo(page, 0.1);
    await expect(region(page, 'outer')).toHaveCount(0);
    await zoomTo(page, 0.099);
    await expect(region(page, 'outer')).toBeVisible();
    await expect(shell(page, 'note')).toHaveCSS('opacity', '1');
    await zoomTo(page, 0.119);
    await expect(region(page, 'outer')).toBeVisible();
    await zoomTo(page, 0.12);
    await expect(region(page, 'outer')).toHaveCount(0);
    await expect(shell(page, 'office').locator('[data-study-label]')).toHaveCSS(
      'opacity',
      '1',
    );
    expect(
      await page.evaluate(() => window.frameZoomFixture.snapshot()),
    ).toEqual(audit.snapshot);
    expect(audit.writes).toEqual([]);
    expect(audit.errors).toEqual([]);
  });
}

test('Frame uses 10/12 percent hysteresis without a dense Note title gap', async ({
  page,
}) => {
  const audit = await mountFrames(page, {
    contentSize: { width: 240, height: 180 },
    initialZoom: 0.13,
  });
  for (const [zoom, active] of [
    [0.12, false],
    [0.11, false],
    [0.1, false],
    [0.0999, true],
    [0.1, true],
    [0.1199, true],
    [0.12, false],
    [0.11, false],
    [0.0999, true],
  ] as const) {
    await zoomTo(page, zoom);
    const owner = region(page, 'outer');
    if (active) {
      await expect(owner).toBeVisible();
      await expect(owner.locator('[data-frame-region-title]')).toBeVisible();
    } else {
      await expect(owner).toHaveCount(0);
      await expect(shell(page, 'note').locator('[data-study-label]')).toHaveCSS(
        'opacity',
        '1',
      );
      await expect(
        shell(page, 'note').locator('[data-study-title]'),
      ).toBeVisible();
    }
  }
  expect(await page.evaluate(() => window.frameZoomFixture.snapshot())).toEqual(
    audit.snapshot,
  );
  expect(audit.writes).toEqual([]);
  expect(audit.errors).toEqual([]);
});

test('Frame takeover retains the Question mark without restoring its card shell', async ({
  page,
}, testInfo) => {
  const audit = await mountFrames(page, { question: true });
  const questionShell = shell(page, 'question');
  const mark = page.locator(
    '#frame-zoom-fixture [data-takeover-node="question"]',
  );
  const dot = mark.locator('[data-question-takeover-dot]');
  await expect(questionShell).toHaveCSS('opacity', '1');
  await expect(
    questionShell.locator('.question-conversation-question'),
  ).toHaveCSS('font-size', '24px');
  const geometry = await page.evaluate(() =>
    window.frameZoomFixture.snapshot(),
  );
  // Frame takeover enters below 10% and holds until 12%.
  for (const [zoom, readable, suppressed] of [
    [0.24, true, false],
    [0.2, false, false],
    [0.14, false, false],
    [0.1, false, false],
    [0.099, false, true],
    [0.119, false, true],
    [0.12, false, false],
    [0.22, false, false],
    [5.5 / 24, true, false],
  ] as const) {
    await zoomTo(page, zoom);
    await expect(questionShell).toHaveCSS('opacity', readable ? '1' : '0');
    if (suppressed) {
      await expect(region(page, 'outer')).toBeVisible();
      await expect(questionShell).toHaveAttribute(
        'data-frame-suppressed',
        'true',
      );
      await expect(shell(page, 'note')).toHaveCSS('opacity', '1');
      await expect(dot).toBeVisible();
      await expect(dot).toHaveCSS('background-color', 'rgb(255, 255, 255)');
      expect(
        await dot.evaluate((element) => {
          const style = getComputedStyle(element);
          return parseFloat(style.borderRadius) >= parseFloat(style.width) / 2;
        }),
      ).toBe(true);
      await expect(mark.locator('[data-question-takeover-avatar]')).toHaveCount(
        0,
      );
      await expect(mark.locator('svg')).toHaveCount(0);
      const bounds = await dot.boundingBox();
      expect(bounds?.width).toBeCloseTo(180 * 0.75 * zoom, 1);
      expect(bounds?.height).toBeCloseTo(180 * 0.75 * zoom, 1);
    } else {
      await expect(region(page, 'outer')).toHaveCount(0);
      await expect(dot).toHaveCount(0);
      if (!readable) {
        await expect(
          mark.locator('[data-question-takeover-avatar]'),
        ).toBeVisible();
      }
    }
    await expect(mark).toHaveCSS('opacity', readable ? '0' : '1');
    if (!readable) {
      await expect(mark).toBeVisible();
      const markBody = mark.locator(':scope > .nopan');
      await expect(markBody).toHaveCSS('pointer-events', 'auto');
      expect(
        await markBody.evaluate((element) => {
          const bounds = element.getBoundingClientRect();
          const hit = document.elementFromPoint(
            bounds.x + bounds.width / 2,
            bounds.y + bounds.height / 2,
          );
          return hit !== null && element.contains(hit);
        }),
      ).toBe(true);
    }
    await page.screenshot({
      path: testInfo.outputPath(`question-frame-${zoom}.png`),
    });
    if (zoom === 0.099) {
      await page.evaluate(() => document.documentElement.classList.add('dark'));
      await expect(dot).toHaveCSS('background-color', 'oklch(0.87 0 0)');
      await page.screenshot({
        path: testInfo.outputPath('question-frame-dark.png'),
      });
      await page.evaluate(() =>
        document.documentElement.classList.remove('dark'),
      );
    }
  }
  expect(await page.evaluate(() => window.frameZoomFixture.snapshot())).toEqual(
    geometry,
  );
  expect(audit.writes).toEqual([]);
  expect(audit.errors).toEqual([]);
});

test('Question opens from initial far zoom without restoring its card or changing zoom', async ({
  page,
}, testInfo) => {
  const audit = await mountFrames(page, {
    question: true,
    initialZoom: 0.2,
    conversation: true,
  });
  const card = shell(page, 'question');
  const portal = page.locator(
    '#frame-zoom-fixture [data-takeover-node="question"]',
  );
  const mark = portal.locator('[data-question-takeover-mark]');
  const avatar = portal.locator('[data-question-takeover-avatar]');
  await expect(card).toHaveCSS('opacity', '0');
  await expect(portal).toHaveCSS('opacity', '1');
  const before = await page.evaluate(() =>
    window.frameZoomFixture.rf.getViewport(),
  );
  const cardBounds = await card.boundingBox();
  const avatarBounds = await avatar.boundingBox();
  expect(avatarBounds?.height).toBeCloseTo(
    Math.min(cardBounds!.height, cardBounds!.width) * 0.75,
    1,
  );
  await mark.dblclick();
  await expect(mark).toHaveAttribute('data-open', 'true');
  await expect(portal.locator('.question-agent-badge-bubble')).toBeVisible();
  await expect(card).toHaveCSS('opacity', '0');
  await expect(portal).toHaveCSS('opacity', '1');
  expect((await avatar.boundingBox())?.height).toBeCloseTo(
    avatarBounds!.height,
    1,
  );
  expect(
    await page.evaluate(() => window.frameZoomFixture.rf.getViewport()),
  ).toEqual(before);
  await page.screenshot({ path: testInfo.outputPath('far-open.png') });
  await page.evaluate(async () => {
    const modulePath = '/src/store/panelStore.ts';
    const { usePanelStore } = await import(modulePath);
    usePanelStore.getState().setRightCollapsed(true);
  });
  await expect(mark).toHaveAttribute('data-open', 'false');
  await expect(card).toHaveCSS('opacity', '0');
  await zoomTo(page, 5.5 / 24);
  await expect(card).toHaveCSS('opacity', '1');
  await expect(portal).toHaveCSS('opacity', '0');
  expect(audit.writes).toEqual([]);
  expect(audit.errors).toEqual([]);
});

test('Question uses screen-font thresholds for small titles', async ({
  page,
}) => {
  const audit = await mountFrames(page, {
    question: true,
    questionFont: 12,
    initialZoom: 0.6,
  });
  const card = shell(page, 'question');
  const portal = page.locator(
    '#frame-zoom-fixture [data-takeover-node="question"]',
  );
  await expect(card.locator('.question-conversation-question')).toHaveCSS(
    'font-size',
    '12px',
  );
  for (const [zoom, readable] of [
    [0.49, true],
    [5 / 12, true],
    [0.41, false],
    [0.45, false],
    [5.5 / 12, true],
  ] as const) {
    await zoomTo(page, zoom);
    await expect(card).toHaveCSS('opacity', readable ? '1' : '0');
    await expect(portal).toHaveCSS('opacity', readable ? '0' : '1');
  }
  expect(audit.writes).toEqual([]);
  expect(audit.errors).toEqual([]);
});

test('Question large titles stay readable until Frame suppression takes over', async ({
  page,
}) => {
  const audit = await mountFrames(page, { question: true, questionFont: 48 });
  const card = shell(page, 'question');
  const portal = page.locator(
    '#frame-zoom-fixture [data-takeover-node="question"]',
  );
  await expect(card.locator('.question-conversation-question')).toHaveCSS(
    'font-size',
    '48px',
  );
  await zoomTo(page, 0.2);
  await expect(card).toHaveCSS('opacity', '1');
  await expect(portal).toHaveCSS('opacity', '0');
  // 48px stays above the 5px screen-font floor down to the Frame threshold.
  await zoomTo(page, 0.105);
  await expect(card).toHaveCSS('opacity', '1');
  await expect(portal).toHaveCSS('opacity', '0');
  await zoomTo(page, 0.099);
  await expect(card).toHaveCSS('opacity', '0');
  await expect(portal).toHaveCSS('opacity', '1');
  await expect(portal.locator('[data-question-takeover-dot]')).toBeVisible();
  await zoomTo(page, 0.12);
  await expect(card).toHaveCSS('opacity', '1');
  await expect(portal).toHaveCSS('opacity', '0');
  expect(audit.writes).toEqual([]);
  expect(audit.errors).toEqual([]);
});

test('region takeover preserves same-accent Text and Note structure and dims only internal edges', async ({
  page,
}, testInfo) => {
  const audit = await mountFrames(page, { structure: true });
  const internal = page.locator(
    '#frame-zoom-fixture .react-flow__edge[data-id="text-edge"]',
  );
  const cross = page.locator(
    '#frame-zoom-fixture .react-flow__edge[data-id="cross-edge"]',
  );
  await expect(internal.locator('[data-frame-internal-edge]')).toHaveCount(0);
  const borderOf = (id: string) =>
    shell(page, id).evaluate((el) => getComputedStyle(el).borderTopColor);
  const [noteBorder, textBorderBefore] = await Promise.all([
    borderOf('note'),
    borderOf('text'),
  ]);
  await zoomTo(page, 0.099);
  for (const id of ['note', 'text', 'office']) {
    await expect(shell(page, id)).toHaveCSS('opacity', '1');
    await expect(shell(page, id).locator('.semantic-lod-content')).toHaveCSS(
      'visibility',
      'hidden',
    );
  }
  const backgrounds = await Promise.all(
    ['note', 'text', 'office'].map((id) =>
      shell(page, id).evaluate((el) => getComputedStyle(el).backgroundColor),
    ),
  );
  expect(backgrounds[0]).not.toBe('rgba(0, 0, 0, 0)');
  expect(new Set(backgrounds).size).toBe(1);
  expect(backgrounds[0]).toMatch(/^color\(srgb [^/]+(?:\/\s*1)?\)$/);
  // Suppression keeps each shell's own boundary; only the region veil dims it.
  expect(noteBorder).not.toMatch(/\/\s*0\)|rgba\(0, 0, 0, 0\)/);
  expect(await borderOf('note')).toBe(noteBorder);
  expect(await borderOf('text')).toBe(textBorderBefore);
  await expect(internal.locator('[data-frame-internal-edge]')).toHaveAttribute(
    'opacity',
    '0.4',
  );
  await expect(cross.locator('[data-frame-internal-edge]')).toHaveCount(0);
  await expect(
    page.getByText('Internal relation', { exact: true }),
  ).toBeHidden();
  await expect(page.getByText('Cross region', { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('frame-structure.png') });
  await zoomTo(page, 0.2);
  await expect(shell(page, 'text').locator('.semantic-lod-content')).toHaveCSS(
    'visibility',
    'visible',
  );
  await expect(internal.locator('[data-frame-internal-edge]')).toHaveCount(0);
  await expect(
    page.getByText('Internal relation', { exact: true }),
  ).toBeVisible();
  expect(await page.evaluate(() => window.frameZoomFixture.snapshot())).toEqual(
    audit.snapshot,
  );
  expect(audit.writes).toEqual([]);
  expect(audit.errors).toEqual([]);
});

for (const accent of ['white', 'teal']) {
  test(`far Frame ${accent} keeps a top-centered block with a trailing count badge`, async ({
    page,
  }, testInfo) => {
    const audit = await mountFrames(page, { narrow: true, accent });
    for (const dark of [false, true]) {
      await page.evaluate(
        (dark) => document.documentElement.classList.toggle('dark', dark),
        dark,
      );
      for (const zoom of [0.07, 0.09, 0.06]) {
        await zoomTo(page, zoom);
        const owner = region(page, 'outer');
        const count = owner.locator('[data-frame-region-count]');
        const title = owner.locator('[data-frame-region-title]');
        await expect(count).toHaveText('1');
        await expect(count).toHaveCSS('align-items', 'center');
        await expect(count).toHaveCSS('height', '10px');
        await expect(count).toHaveCSS('width', '10px');
        await expect(owner.locator('[data-frame-region-marker]')).toHaveCount(
          0,
        );
        await expect(title).toHaveCSS('text-align', 'left');
        await expect(title).toHaveCSS('font-size', '12px');
        await expect(title).toHaveCSS('line-height', '16px');
        await expect(title).toHaveCSS('font-weight', '500');
        const veil = owner.locator('[data-frame-region-veil]');
        await expect(veil).toHaveCSS('opacity', '0.6');
        await expect(veil).toHaveCSS('pointer-events', 'none');
        await expect(owner.locator('[data-frame-region-label]')).toHaveCSS(
          'opacity',
          '1',
        );
        const frameBox = await owner.boundingBox();
        const veilBox = await veil.boundingBox();
        expect(veilBox).toEqual(frameBox);
        const labelBox = await owner
          .locator('[data-frame-region-label]')
          .boundingBox();
        const titleBox = await title.boundingBox();
        if (!frameBox || !labelBox || !titleBox)
          throw new Error('Missing region geometry');
        const countBox = await count.boundingBox();
        if (!countBox) throw new Error('Missing count badge');
        if ((await owner.locator('[data-frame-region-inline]').count()) === 0) {
          expect(countBox.y).toBeGreaterThanOrEqual(
            titleBox.y + titleBox.height - 0.1,
          );
        }
        expect(countBox.x).toBeGreaterThanOrEqual(labelBox.x - 0.1);
        expect(countBox.x + countBox.width).toBeLessThanOrEqual(
          labelBox.x + labelBox.width + 0.1,
        );
        expect(countBox.y + countBox.height).toBeLessThanOrEqual(
          frameBox.y + frameBox.height - 8 * zoom + 0.1,
        );
        expect(labelBox.x).toBeGreaterThan(frameBox.x);
        expect(labelBox.y).toBeGreaterThanOrEqual(frameBox.y);
        expect(titleBox.x).toBeGreaterThanOrEqual(labelBox.x - 0.1);
        expect(titleBox.y).toBeCloseTo(labelBox.y, 1);
        const headerPosition = await shell(page, 'outer')
          .locator('[data-frame-header] > div')
          .evaluate((element) => {
            const style = getComputedStyle(element);
            return {
              left: Number.parseFloat(style.left),
              top: Number.parseFloat(style.top),
              width: Number.parseFloat(style.maxWidth),
            };
          });
        expect(labelBox.x + labelBox.width / 2).toBeCloseTo(
          frameBox.x + frameBox.width / 2,
          1,
        );
        expect(labelBox.y - frameBox.y).toBeCloseTo(
          headerPosition.top * zoom,
          1,
        );
        expect(labelBox.width).toBeCloseTo(headerPosition.width * zoom, 1);
        await page.screenshot({
          path: testInfo.outputPath(
            `${accent}-${dark ? 'dark' : 'light'}-${zoom}.png`,
          ),
        });
      }
    }
    expect(audit.writes).toEqual([]);
    expect(audit.errors).toEqual([]);
  });
}

test('Agent title starts on the first line before the count badge', async ({
  page,
}, testInfo) => {
  const audit = await mountFrames(page, {
    narrow: true,
    narrowHeight: 816,
    regionTitle: 'Agent 任务编排 IDE',
  });
  await zoomTo(page, 0.07);
  for (const zoom of [0.095, 0.09, 0.085, 0.08, 0.079, 0.09]) {
    await zoomTo(page, zoom);
    const owner = region(page, 'outer');
    const title = owner.locator('[data-frame-region-title]');
    const result = await title.evaluate((element) => {
      const word = element.querySelector('[data-study-word]');
      const label = element.closest('[data-frame-region-label]');
      if (!word || !label) throw new Error('Missing Frame title');
      const bounds = element.getBoundingClientRect();
      const probe = document.createElement('span');
      probe.textContent = word.textContent;
      probe.style.cssText = `position:absolute;visibility:hidden;white-space:nowrap;font:${getComputedStyle(element).font}`;
      label.append(probe);
      const wordWidth = probe.getBoundingClientRect().width;
      probe.remove();
      return {
        wordWidth,
        height: bounds.height,
        availableHeight: Number.parseFloat(getComputedStyle(label).maxHeight),
        wordRects: [...word.getClientRects()].map((rect) => ({
          top: rect.top - bounds.top,
          bottom: rect.bottom - bounds.top,
          left: rect.left - bounds.left,
          width: rect.width,
        })),
        width: bounds.width,
        lines: Number(getComputedStyle(element).webkitLineClamp),
        inline: !!element.closest('[data-frame-region-inline]'),
      };
    });
    if (!result.inline)
      expect(result.lines).toBe(Math.floor(result.availableHeight / 16) - 1);
    expect(result.height).toBeLessThanOrEqual(result.availableHeight);
    // A fitting Latin word wraps intact; only an overwide one may break.
    if (result.wordWidth <= result.width)
      expect(result.wordRects).toHaveLength(1);
    else expect(result.wordRects.length).toBeGreaterThan(1);
    for (const rect of result.wordRects) {
      expect(rect.width).toBeLessThanOrEqual(result.width + 0.1);
      expect(rect.bottom).toBeLessThanOrEqual(result.height + 0.1);
    }
    expect(result.wordRects[0].top).toBeLessThan(16);
    expect(result.wordRects[0].left).toBeCloseTo(0, 1);
    await expect(owner.locator('[data-frame-region-count]')).toHaveText('1');
    await owner.screenshot({ path: testInfo.outputPath(`agent-${zoom}.png`) });
  }
  expect(await page.evaluate(() => window.frameZoomFixture.snapshot())).toEqual(
    audit.snapshot,
  );
  expect(audit.writes).toEqual([]);
  expect(audit.errors).toEqual([]);
});

for (const [titleText, childCount, mobile] of [
  ['AI', 6, false],
  ['产品研究资料 AI', 7, false],
  [
    'A very long Frame title with research notes and supporting documents',
    12,
    true,
  ],
  ['很长的分组标题需要省略但数量徽章必须始终保持完整可见', 120, false],
] as const) {
  test(`trailing badge ${childCount} stays visible after short or clipped titles`, async ({
    page,
  }, testInfo) => {
    if (mobile) await page.setViewportSize({ width: 390, height: 844 });
    const audit = await mountFrames(page, {
      narrow: true,
      regionTitle: titleText,
      narrowChildCount: childCount,
    });
    for (const zoom of [0.07, 0.09, 0.06, 0.09, 0.07]) {
      await zoomTo(page, zoom);
      const owner = region(page, 'outer');
      const count = owner.locator('[data-frame-region-count]');
      await expect(count).toHaveText(String(childCount));
      await expect(count).toHaveCSS('font-size', '7px');
      await expect(count).toHaveCSS('height', '10px');
      if (childCount < 10) await expect(count).toHaveCSS('width', '10px');
      const bounds = await owner.evaluate((element) => {
        const title = element.querySelector('[data-frame-region-title]');
        const count = element.querySelector('[data-frame-region-count]');
        const label = element.querySelector('[data-frame-region-label]');
        if (!title || !count || !label)
          throw new Error('Missing trailing count layout');
        const range = document.createRange();
        range.selectNodeContents(count);
        const titleRange = document.createRange();
        titleRange.selectNodeContents(title);
        const lastTitleFragment = [...titleRange.getClientRects()]
          .filter((rect) => rect.width > 0)
          .at(-1);
        if (!lastTitleFragment) throw new Error('Missing title text');
        return {
          title: title.getBoundingClientRect().toJSON(),
          count: count.getBoundingClientRect().toJSON(),
          digits: range.getBoundingClientRect().toJSON(),
          label: label.getBoundingClientRect().toJSON(),
          frame: element.getBoundingClientRect().toJSON(),
          fullTitleHeight: title.scrollHeight,
          lastTitleFragment: lastTitleFragment.toJSON(),
          inline: !!element.querySelector('[data-frame-region-inline]'),
        };
      });
      expect(bounds.count.right).toBeLessThanOrEqual(bounds.label.right + 0.1);
      expect(bounds.count.bottom).toBeLessThanOrEqual(
        bounds.frame.bottom - 8 * zoom + 0.1,
      );
      expect(bounds.digits.left).toBeGreaterThanOrEqual(bounds.count.left);
      expect(bounds.digits.right).toBeLessThanOrEqual(bounds.count.right);
      expect(bounds.digits.bottom).toBeLessThanOrEqual(
        bounds.count.bottom + 0.1,
      );
      if ((childCount === 6 || childCount === 7) && zoom >= 0.09) {
        expect(bounds.inline, JSON.stringify(bounds)).toBe(true);
        if (childCount === 7) expect(bounds.title.height).toBeGreaterThan(16);
      }
      if (bounds.inline) {
        expect(
          Math.abs(
            (bounds.count.top + bounds.count.bottom) / 2 -
              (bounds.lastTitleFragment.top + bounds.lastTitleFragment.bottom) /
                2,
          ),
        ).toBeLessThanOrEqual(1);
        expect(bounds.count.left - bounds.lastTitleFragment.right).toBeCloseTo(
          3,
          1,
        );
      } else {
        expect(bounds.count.top).toBeGreaterThanOrEqual(
          bounds.title.bottom - 0.1,
        );
        expect(bounds.count.left).toBeCloseTo(bounds.title.left, 1);
      }
      if (childCount >= 12 && zoom <= 0.1)
        expect(bounds.fullTitleHeight).toBeGreaterThan(bounds.title.height);
      await owner.screenshot({
        path: testInfo.outputPath(`count-${childCount}-${zoom}.png`),
      });
    }
    expect(
      await page.evaluate(() => window.frameZoomFixture.snapshot()),
    ).toEqual(audit.snapshot);
    expect(audit.writes).toEqual([]);
    expect(audit.errors).toEqual([]);
  });
}

for (const [titleText, narrow, height, count] of [
  ['AI', false, 728, 1],
  ['终端基础研究资料', true, 728, 1],
  ['GenUI: HCI 论文与交互研究', false, 728, 6],
  ['Research notes and supporting documents', true, 728, 120],
  ['只能显示数量的分组', true, 360, 7],
] as const) {
  test(`centered Frame block: ${titleText}`, async ({ page }, testInfo) => {
    const audit = await mountFrames(page, {
      narrow,
      narrowHeight: height,
      narrowChildCount: count,
      regionTitle: titleText,
    });
    for (const zoom of [0.07, 0.06, 0.075, 0.09]) {
      await zoomTo(page, zoom);
      const owner = region(page, 'outer');
      await expect(owner.locator('[data-frame-region-count]')).toBeVisible();
      await expect
        .poll(() =>
          owner.evaluate((frame) => {
            const title = frame.querySelector<HTMLElement>(
              '[data-frame-region-title]',
            );
            const badge = frame.querySelector('[data-frame-region-count]');
            const label = frame.querySelector('[data-frame-region-label]');
            if (!title || !badge || !label)
              throw new Error('Missing Frame label content');
            const frameBox = frame.getBoundingClientRect();
            const titleBox = title.getBoundingClientRect();
            const labelBox = label.getBoundingClientRect();
            const range = document.createRange();
            range.selectNodeContents(title);
            const rects = [...range.getClientRects()].filter(
              (rect) =>
                rect.width > 0 &&
                rect.bottom > titleBox.top &&
                rect.top < titleBox.bottom,
            );
            const last = rects.at(-1);
            if (last && title.scrollHeight > title.clientHeight) {
              const ellipsis = frame.querySelector(
                '[data-frame-region-ellipsis]',
              );
              if (!ellipsis) throw new Error('Missing ellipsis measurement');
              rects.push(
                new DOMRect(
                  last.right,
                  last.top,
                  Math.min(
                    ellipsis.getBoundingClientRect().width,
                    titleBox.right - last.right,
                  ),
                  last.height,
                ),
              );
            }
            rects.push(badge.getBoundingClientRect());
            const left = Math.min(...rects.map((rect) => rect.left));
            const right = Math.max(
              ...rects.map((rect) => Math.min(rect.right, labelBox.right)),
            );
            return Math.abs(
              (left + right) / 2 - (frameBox.left + frameBox.width / 2),
            );
          }),
        )
        .toBeLessThan(0.15);
      const badge = await owner
        .locator('[data-frame-region-count]')
        .boundingBox();
      const frame = await owner.boundingBox();
      if (!badge || !frame) throw new Error('Missing centered badge bounds');
      expect(badge.x).toBeGreaterThanOrEqual(frame.x);
      expect(badge.x + badge.width).toBeLessThanOrEqual(
        frame.x + frame.width + 0.1,
      );
      await expect(owner.locator('[data-frame-region-title]')).toHaveCSS(
        'text-align',
        'left',
      );
      if (height === 360 && zoom === 0.06)
        await expect(owner.locator('[data-frame-region-title]')).toBeHidden();
      await owner.screenshot({
        path: testInfo.outputPath(`centered-${zoom}.png`),
        scale: 'css',
      });
    }
    await zoomTo(page, 0.12);
    await expect(region(page, 'outer')).toHaveCount(0);
    expect(
      await page.evaluate(() => window.frameZoomFixture.snapshot()),
    ).toEqual(audit.snapshot);
    expect(audit.writes).toEqual([]);
    expect(audit.errors).toEqual([]);
  });
}

test('centers the painted CJK ellipsis without clipping it', async ({
  page,
}) => {
  const audit = await mountFrames(page, {
    narrow: true,
    regionTitle: '终端基础研究资料',
  });
  await zoomTo(page, 0.07);
  const owner = region(page, 'outer');
  await expect(owner.locator('[data-frame-region-title]')).toBeVisible();
  // Pick the zoom whose label width holds exactly two glyphs plus the ellipsis,
  // so the clamped line is the widest painted line whatever the system font.
  const zoom = await owner.evaluate((frame) => {
    const title = frame.querySelector('[data-frame-region-title]');
    const label = frame.querySelector<HTMLElement>('[data-frame-region-label]');
    if (!title || !label) throw new Error('Missing Frame title');
    const reference = document.createElement('span');
    reference.textContent = '基础\u2026';
    reference.style.cssText = `position:absolute;visibility:hidden;white-space:nowrap;font:${getComputedStyle(title).font}`;
    label.append(reference);
    const paintedWidth = reference.getBoundingClientRect().width;
    reference.remove();
    return (paintedWidth + 0.3) / (Number.parseFloat(label.style.width) / 0.07);
  });
  expect(zoom).toBeGreaterThan(0.07);
  expect(zoom).toBeLessThan(0.1);
  await zoomTo(page, zoom);
  await expect(owner.locator('[data-frame-region-title]')).toBeVisible();
  await expect
    .poll(() =>
      owner.evaluate((frame) => {
        const title = frame.querySelector<HTMLElement>(
          '[data-frame-region-title]',
        );
        const label = frame.querySelector('[data-frame-region-label]');
        if (!title || !label) throw new Error('Missing clamped Frame title');
        if (title.scrollHeight <= title.clientHeight)
          throw new Error('Expected an overflowing title');
        const reference = document.createElement('span');
        reference.textContent = '基础\u2026';
        reference.style.cssText = `position:absolute;visibility:hidden;white-space:nowrap;font:${getComputedStyle(title).font}`;
        label.append(reference);
        const paintedWidth = reference.getBoundingClientRect().width;
        reference.remove();
        const titleBox = title.getBoundingClientRect();
        const frameBox = frame.getBoundingClientRect();
        const labelBox = label.getBoundingClientRect();
        return Math.max(
          Math.abs(
            titleBox.left +
              paintedWidth / 2 -
              (frameBox.left + frameBox.width / 2),
          ),
          titleBox.left + paintedWidth - labelBox.right,
        );
      }),
    )
    .toBeLessThan(0.15);
  expect(await page.evaluate(() => window.frameZoomFixture.snapshot())).toEqual(
    audit.snapshot,
  );
  expect(audit.writes).toEqual([]);
  expect(audit.errors).toEqual([]);
});

test('blank-gap regression: root Frame fallback uses the rendered label area at six percent', async ({
  page,
}) => {
  const audit = await mountFrames(page, { narrow: true });
  await zoomTo(page, 0.06);
  const label = region(page, 'outer').locator('[data-frame-region-label]');
  await expect(label).toBeVisible();
  await expect(label.locator('[data-frame-region-title]')).toBeVisible();
  const [labelBox, frameBox] = await Promise.all([
    label.boundingBox(),
    shell(page, 'outer').boundingBox(),
  ]);
  if (!labelBox || !frameBox) throw new Error('Missing fallback geometry');
  expect(labelBox.width).toBeCloseTo(24.72, 1);
  expect(labelBox.x + labelBox.width).toBeLessThanOrEqual(
    frameBox.x + frameBox.width + 0.1,
  );
  expect(labelBox.y + labelBox.height).toBeLessThanOrEqual(
    frameBox.y + frameBox.height + 0.1,
  );
  await zoomTo(page, 0.12);
  await expect(region(page, 'outer')).toHaveCount(0);
  expect(await page.evaluate(() => window.frameZoomFixture.snapshot())).toEqual(
    audit.snapshot,
  );
  expect(audit.writes).toEqual([]);
  expect(audit.errors).toEqual([]);
});

test('blank-gap regression: standalone playground Frames share root fallback', async ({
  page,
}) => {
  await page.goto('/playground/design#zoomed-overview');
  const slider = page.getByRole('slider', {
    name: 'Readability study zoom',
    exact: true,
  });
  const regions = page.locator('#zoomed-overview [data-study-frame-region]');
  await slider.fill('12');
  await expect(regions).not.toHaveCount(0);
  for (const region of await regions.all())
    await expect(region).toHaveAttribute('aria-hidden', 'true');
  await slider.fill('6');
  for (const region of await regions.all()) {
    await expect(region).toHaveAttribute('aria-hidden', 'false');
    await expect(region.locator('[data-frame-region-label]')).toBeVisible();
  }
  await slider.fill('11');
  for (const region of await regions.all())
    await expect(region).toHaveAttribute('aria-hidden', 'false');
  await slider.fill('12');
  for (const region of await regions.all())
    await expect(region).toHaveAttribute('aria-hidden', 'true');
});

test('single-column 440px Frames visibly take over before shrinking below readable bounds', async ({
  page,
}) => {
  const audit = await mountFrames(page, { narrow: true });
  await zoomTo(page, 0.18);
  await expect(region(page, 'outer')).toHaveCount(0);
  await zoomTo(page, 0.1);
  await expect(region(page, 'outer')).toHaveCount(0);
  for (const zoom of [0.099, 0.09, 0.08, 0.07]) {
    await zoomTo(page, zoom);
    const label = region(page, 'outer').locator('[data-frame-region-label]');
    await expect(label).toBeVisible();
    await expect(label).toHaveCSS('font-size', '12px');
    const availableHeight = await label.evaluate((element) =>
      Number.parseFloat(getComputedStyle(element).maxHeight),
    );
    await expect(label.locator('[data-frame-region-title]')).toHaveCSS(
      '-webkit-line-clamp',
      (await label.locator('[data-frame-region-inline]').count()) > 0
        ? 'none'
        : String(Math.floor(availableHeight / 16) - 1),
    );
    await expect(label.locator('[data-frame-region-count]')).toBeVisible();
    await expect(shell(page, 'note')).toHaveCSS('opacity', '1');
    const frameBounds = await shell(page, 'outer').boundingBox();
    const labelBounds = await label.boundingBox();
    if (!frameBounds || !labelBounds)
      throw new Error('Missing region geometry');
    // The title owns the complete centered width.
    expect(labelBounds.width).toBeGreaterThanOrEqual(24);
    expect(labelBounds.y).toBeGreaterThan(frameBounds.y);
    expect(labelBounds.y + labelBounds.height).toBeLessThanOrEqual(
      frameBounds.y + frameBounds.height - 8 * zoom + 0.1,
    );
    expect(labelBounds.x).toBeGreaterThan(frameBounds.x);
    expect(labelBounds.x + labelBounds.width).toBeLessThanOrEqual(
      frameBounds.x + frameBounds.width - 8 * zoom + 0.1,
    );
  }
  await zoomTo(page, 0.06);
  await expect(region(page, 'outer')).toBeVisible();
  // Below one title line even the best-effort root label is released.
  await zoomTo(page, 0.02);
  await expect(region(page, 'outer')).toHaveCount(0);
  await expect(shell(page, 'note')).toHaveCSS('opacity', '1');
  await zoomTo(page, 0.119);
  await expect(region(page, 'outer')).toBeVisible();
  await zoomTo(page, 0.12);
  await expect(region(page, 'outer')).toHaveCount(0);
  expect(await page.evaluate(() => window.frameZoomFixture.snapshot())).toEqual(
    audit.snapshot,
  );
  expect(audit.writes).toEqual([]);
  expect(audit.errors).toEqual([]);
});

test('Frame region replaces mixed child content, retains footprints and edges, and restores with hysteresis', async ({
  page,
}, testInfo) => {
  const audit = await mountFrames(page);
  await zoomTo(page, 0.1);
  await expect(region(page, 'outer')).toHaveCount(0);
  await zoomTo(page, 0.099);
  await expect(region(page, 'outer')).toBeVisible();
  await expect(
    shell(page, 'outer').locator('[data-frame-header]'),
  ).toHaveAttribute('aria-hidden', 'true');
  for (const id of ['note', 'office']) {
    await expect(shell(page, id)).toHaveCSS('opacity', '1');
    await expect(
      shell(page, id).locator('.semantic-lod-content'),
    ).toHaveAttribute('inert', '');
    await expect(shell(page, id).locator('.semantic-lod-content')).toHaveCSS(
      'visibility',
      'hidden',
    );
    await expect(shell(page, id).locator('[data-study-label]')).toHaveCSS(
      'opacity',
      '0',
    );
  }
  await expect(region(page, 'empty')).toHaveCount(0);
  const label = region(page, 'outer').locator('[data-frame-region-label]');
  // Visibility assertions alone miss labels painted underneath opaque shells.
  expect(
    await region(page, 'outer').evaluate((el) => getComputedStyle(el).zIndex),
  ).toBe('21');
  const paintedOnTop = await label.evaluate((el) => {
    const previous = el.style.pointerEvents;
    el.style.pointerEvents = 'auto';
    try {
      const rect = el.getBoundingClientRect();
      const hit = document.elementFromPoint(
        rect.x + rect.width / 2,
        rect.y + rect.height / 2,
      );
      return hit
        ?.closest('[data-frame-region-owner]')
        ?.getAttribute('data-frame-region-owner');
    } finally {
      el.style.pointerEvents = previous;
    }
  });
  expect(paintedOnTop).toBe('outer');
  await expect(label).toHaveCSS('font-size', '12px');
  await expect(label).toHaveCSS('line-height', '16px');
  await expect(
    region(page, 'outer').locator('[data-frame-region-count]'),
  ).toHaveCount(1);
  const positions = await page.evaluate(() => {
    const frame = document
      .querySelector('#frame-zoom-fixture .react-flow__node[data-id="outer"]')
      ?.getBoundingClientRect();
    const label = document
      .querySelector('#frame-zoom-fixture [data-frame-region-label]')
      ?.getBoundingClientRect();
    if (!frame || !label) throw new Error('Missing label');
    return {
      dx: label.x - frame.x,
      dy: label.y - frame.y,
    };
  });
  expect(positions.dx).toBeGreaterThan(0);
  expect(positions.dy).toBeGreaterThan(0);
  await expect(
    page.locator('#frame-zoom-fixture .react-flow__edge-path'),
  ).toHaveCount(1);
  await page.screenshot({ path: testInfo.outputPath('frame-region.png') });
  await zoomTo(page, 0.119);
  await expect(region(page, 'outer')).toBeVisible();
  await zoomTo(page, 0.12);
  await expect(region(page, 'outer')).toHaveCount(0);
  await expect(shell(page, 'note')).toHaveCSS('opacity', '1');
  await expect(
    shell(page, 'outer').locator('[data-frame-header]'),
  ).toBeVisible();
  expect(await page.evaluate(() => window.frameZoomFixture.snapshot())).toEqual(
    audit.snapshot,
  );
  expect(audit.writes).toEqual([]);
  expect(audit.errors).toEqual([]);
});

for (const innerSize of [
  { width: 440, height: 728 },
  { width: 800, height: 600 },
]) {
  test(`nested ${innerSize.width}px Frame hands off without a blank interval`, async ({
    page,
  }) => {
    const audit = await mountFrames(page, { nested: true, innerSize });
    // Enter below 10%, sweep to 6%, then climb back through the 12% exit band.
    const down = Array.from({ length: 40 }, (_, i) => (99 - i) / 1000);
    const up = Array.from({ length: 60 }, (_, i) => (60 + i) / 1000);
    for (const zoom of [...down, ...up]) {
      await zoomTo(page, zoom);
      const owners = page.locator(
        '#frame-zoom-fixture [data-frame-region-owner]',
      );
      await expect(owners).toHaveCount(1);
      await expect(owners).toBeVisible();
      const title = owners.locator('[data-frame-region-label]');
      await expect(title).toHaveCSS('font-size', '12px');
      expect(
        await title.evaluate((el) => {
          el.style.pointerEvents = 'auto';
          try {
            const box = el.getBoundingClientRect();
            const hit = document.elementFromPoint(
              box.x + box.width / 2,
              box.y + box.height / 2,
            );
            return (
              hit?.closest('[data-frame-region-owner]') ===
              el.closest('[data-frame-region-owner]')
            );
          } finally {
            el.style.pointerEvents = '';
          }
        }),
      ).toBe(true);
    }
    expect(
      await page.evaluate(() => window.frameZoomFixture.snapshot()),
    ).toEqual(audit.snapshot);
    expect(audit.writes).toEqual([]);
    expect(audit.errors).toEqual([]);
  });
}

test('visible outer Frame owns nested labels; too-small regions release descendants', async ({
  page,
}) => {
  const audit = await mountFrames(page, { nested: true });
  await zoomTo(page, 0.15);
  const outerTitle = frameTitle(page, 'outer');
  const innerTitle = frameTitle(page, 'inner');
  await expect(outerTitle).toBeVisible();
  await expect(innerTitle).toBeVisible();
  await expect
    .poll(async () => {
      const [outer, inner] = await Promise.all([
        outerTitle.boundingBox(),
        innerTitle.boundingBox(),
      ]);
      return outer && inner ? outer.y + outer.height - inner.y : Infinity;
    })
    .toBeLessThanOrEqual(0.5);
  await zoomTo(page, 0.099);
  await expect(region(page, 'inner')).toBeVisible();
  await expect(region(page, 'outer')).toHaveCount(0);
  await zoomTo(page, 0.1);
  await expect(region(page, 'inner')).toBeVisible();
  await expect(region(page, 'outer')).toHaveCount(0);
  await zoomTo(page, 0.08);
  // The inner Frame no longer fits; the parent replaces it in the same update.
  await expect(region(page, 'inner')).toHaveCount(0);
  await expect(region(page, 'outer')).toBeVisible();
  await expect(shell(page, 'leaf')).toHaveCSS('opacity', '1');
  await zoomTo(page, 0.079);
  await expect(region(page, 'outer')).toBeVisible();
  await expect(region(page, 'inner')).toHaveCount(0);
  await expect(shell(page, 'inner')).toHaveCSS('opacity', '1');
  await expect(shell(page, 'leaf')).toHaveCSS('opacity', '1');
  await zoomTo(page, 0.119);
  await expect(region(page, 'inner')).toBeVisible();
  await expect(region(page, 'outer')).toHaveCount(0);
  // With no fitting ancestor left, the root keeps a best-effort label while
  // one complete line fits instead of leaving the branch blank.
  await zoomTo(page, 0.03);
  await expect(region(page, 'outer')).toBeVisible();
  await expect(
    region(page, 'outer').locator('[data-frame-region-label]'),
  ).toBeVisible();
  await expect(region(page, 'inner')).toHaveCount(0);
  await expect(shell(page, 'leaf')).toHaveCSS('opacity', '1');
  expect(await page.evaluate(() => window.frameZoomFixture.snapshot())).toEqual(
    audit.snapshot,
  );
  expect(audit.writes).toEqual([]);
  expect(audit.errors).toEqual([]);
});
