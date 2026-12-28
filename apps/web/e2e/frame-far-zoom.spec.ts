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
    headingObstacle = false,
    narrow = false,
    narrowHeight = 728,
    narrowChildCount = 1,
    childLabel = 'note',
    regionTitle = '研究资料与工作笔记',
    intro = '',
    contentSize = { width: 400, height: 320 },
    innerSize = { width: 800, height: 600 },
    structure = false,
    accent = 'teal',
    question = false,
    questionFont = 24,
    initialZoom = 0.3,
    conversation = false,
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
      headingObstacle,
      narrow,
      narrowHeight,
      narrowChildCount,
      childLabel,
      regionTitle,
      intro,
      contentSize,
      innerSize,
      structure,
      accent,
      question,
      questionFont,
      initialZoom,
      conversation,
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
      const {
        FrameZoomContext,
        createFrameZoomStore,
        useFrameHitTargets,
        FrameZoomController,
      } = await import(zoomPath);
      const frameZoom = createFrameZoomStore();
      const marksPath =
        '/src/components/Panels/Canvas/attention/UnseenNodeMarks.tsx';
      const { UnseenNodeMarks } = await import(marksPath);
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
          label: id === 'outer' ? regionTitle : id === 'note' ? childLabel : id,
          ...(id === 'outer' && intro ? { content: intro } : {}),
          sizing: 'manual',
          layoutMode: 'free',
          style: { accent },
          ...(type === 'note'
            ? {
                content: `# ${id}\n\nExisting body text.\n\n- **Resume** with \`attach\``,
                heightMode: 'fixed',
              }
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
              // Keep the Question's own text threshold within the open Frame range.
              makeNode(
                'outer',
                'frame',
                question ? (conversation ? 5600 : 4800) : 1400,
                700,
                0,
                0,
              ),
              makeNode(
                'note',
                'note',
                contentSize.width,
                contentSize.height,
                20,
                64,
                'outer',
              ),
              makeNode('office', 'office', 200, 200, 600, 300, 'outer'),
              makeNode('empty', 'frame', 400, 300, 1500, 0),
            ];
      if (headingObstacle) {
        nodes.push(makeNode('obstacle', 'frame', 440, 100, 300, -120));
      }
      if (narrow) {
        for (let index = 1; index < narrowChildCount; index++) {
          nodes.push(
            makeNode(`extra-${index}`, 'text', 60, 20, 20, 64, 'outer'),
          );
        }
      }
      if (structure) {
        nodes.push(makeNode('text', 'text', 400, 320, 450, 64, 'outer'));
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
        const targets = useFrameHitTargets(liveNodes, frameZoom);
        return h(
          FrameZoomContext.Provider,
          { value: frameZoom },
          h(
            ReactFlow,
            {
              nodes: targets,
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
              onlyRenderVisibleElements: false,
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
            h(UnseenNodeMarks),
          ),
        );
      }
      createRoot(host).render(h(Fixture));
    },
    {
      nested,
      headingObstacle,
      narrow,
      narrowHeight,
      narrowChildCount,
      childLabel,
      regionTitle,
      intro,
      contentSize,
      innerSize,
      structure,
      accent,
      question,
      questionFont,
      initialZoom,
      conversation,
    },
  );
  await expect(
    page.locator('#frame-zoom-fixture [data-frame-header]').first(),
  ).toBeAttached();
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
async function zoomTo(page: Page, zoom: number) {
  await page.evaluate(async (zoom) => {
    await window.frameZoomFixture.rf.setViewport({ x: 60, y: 60, zoom });
  }, zoom);
}

test('a link opens only the required ancestor levels and a second reveal keeps zoom', async ({
  page,
}) => {
  await mountFrames(page, { nested: true, initialZoom: 0.08 });
  const leaf = page.locator(
    '#frame-zoom-fixture .react-flow__node[data-id="leaf"]',
  );
  await expect(leaf).toHaveAttribute('inert', '');
  const reveal = () =>
    page.evaluate(async () => {
      const path = '/src/utils/canvasViewport.ts';
      const { revealNodesOnCanvas } = await import(path);
      const host = document.getElementById('frame-zoom-fixture');
      if (!host) throw new Error('Missing canvas');
      revealNodesOnCanvas(window.frameZoomFixture.rf, host, ['leaf'], 100);
    });
  await reveal();
  await expect(leaf).not.toHaveAttribute('inert', '');
  await expect(leaf).toBeInViewport();
  const zoom = () => page.evaluate(() => window.frameZoomFixture.rf.getZoom());
  await expect.poll(zoom).toBeCloseTo(110 / 200 / 0.85, 4);
  await zoomTo(page, 1.2);
  await reveal();
  await expect(leaf).toBeInViewport();
  expect(await zoom()).toBeCloseTo(1.2);
});

test('expanded frame headings scale above the readability floor', async ({
  page,
}) => {
  await mountFrames(page, { nested: true });
  for (const zoom of [0.5, 0.75, 1]) {
    await zoomTo(page, zoom);
    const input = shell(page, 'outer').locator('[data-frame-header] input');
    await expect(input).toBeVisible();
    await expect(input).toHaveCSS('font-size', `${Math.max(14 / zoom, 24)}px`);
  }
});

test('Note keeps the same document across the former preview threshold', async ({
  page,
}) => {
  const audit = await mountFrames(page, { narrow: true, initialZoom: 0.5 });
  const note = shell(page, 'note');
  const reader = note.locator('.ProseMirror');
  const body = note.locator('.semantic-lod-content');
  const overview = region(page, 'outer');
  await expect(reader).toBeVisible();
  const original = await reader.elementHandle();
  for (const zoom of [0.75, 0.5]) {
    await zoomTo(page, zoom);
    expect(await original?.evaluate((el) => el.isConnected)).toBe(true);
    await expect(body).toHaveCSS('opacity', '1');
    await expect(note.locator('.semantic-lod-placeholder')).toHaveCount(0);
  }
  await zoomTo(page, 0.2);
  await expect(overview).toHaveCSS('opacity', '1');
  await expect(reader).toHaveCount(0);
  await zoomTo(page, 0.8);
  await expect(overview).toHaveCount(0);
  await expect(body).toHaveCSS('opacity', '1');
  await expect(reader).toBeVisible();
  expect(audit.writes).toEqual([]);
  expect(audit.errors).toEqual([]);
});

test('reduced motion removes the outgoing overview immediately', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await mountFrames(page, { narrow: true, initialZoom: 0.2 });
  await expect(region(page, 'outer')).toBeVisible();
  await zoomTo(page, 0.8);
  const body = shell(page, 'note').locator('.semantic-lod-content');
  await expect(body).toHaveCSS('transition-duration', '0s');
  await expect(body).toHaveCSS('opacity', '1');
  expect(await region(page, 'outer').count()).toBe(0);
});

test('idle Notes release Milkdown offscreen and rehydrate on return', async ({
  page,
}) => {
  const audit = await mountFrames(page, { narrow: true, initialZoom: 1 });
  const preview = shell(page, 'note').locator(
    '[data-search-source-ready] .ProseMirror',
  );
  await expect(preview).toBeVisible();
  await page.evaluate(() =>
    window.frameZoomFixture.rf.setViewport({ x: -5000, y: 60, zoom: 1 }),
  );
  await expect(preview).toHaveCount(0);
  await zoomTo(page, 1);
  await expect(preview).toBeVisible();
  expect(audit.writes).toEqual([]);
  expect(audit.errors).toEqual([]);
});

test('grouped and standalone Notes keep the same illustrated preview', async ({
  page,
}) => {
  const audit = await mountFrames(page, { narrow: true });
  await page.route(
    '**/api/canvas/e2e-frame-zoom-memory/artifact/map.svg',
    (route) =>
      route.fulfill({
        contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="120"><rect width="240" height="120" fill="teal"/></svg>',
      }),
  );
  await page.evaluate(async () => {
    const path = '/src/store/canvasStore.ts';
    const { default: store } = (await import(path)) as typeof StoreModule;
    const nodes = store.getState().nodes.map((node) =>
      node.id === 'note'
        ? {
            ...node,
            data: {
              ...node.data,
              content:
                '# Map\n\n[![Route diagram](map.svg)](https://example.com)\n\nDetails',
            },
          }
        : node,
    );
    const note = nodes.find((node) => node.id === 'note');
    if (!note) throw new Error('Missing grouped Note');
    store.setState({
      nodes: [
        ...nodes,
        {
          ...note,
          id: 'loose',
          parentId: undefined,
          position: { x: 500, y: 64 },
        },
      ],
    });
  });
  for (const zoom of [0.5, 0.64, 0.55]) {
    await zoomTo(page, zoom);
    for (const id of ['note', 'loose']) {
      const preview = shell(page, id).locator('.ProseMirror');
      const sizes = await preview
        .locator('h1,p')
        .evaluateAll(
          (els, z) =>
            els.map((el) => parseFloat(getComputedStyle(el).fontSize) * z),
          zoom,
        );
      expect(sizes[0]).toBeCloseTo(Math.max(14, 24 * zoom));
      expect(sizes[1]).toBeCloseTo(12);
      const image = preview.locator('img[src]');
      await expect(image).toHaveAccessibleName('Route diagram');
      await expect(image).toBeInViewport();
      await expect
        .poll(() =>
          image.evaluate((el) => (el as HTMLImageElement).naturalWidth),
        )
        .toBe(240);
      const picture = await image.boundingBox();
      const body = await preview.getByText('Details').boundingBox();
      if (!picture || !body) throw new Error('Missing preview geometry');
      expect(body.y).toBeGreaterThanOrEqual(picture.y + picture.height - 1);
    }
  }
  await page.route('**/artifact/tall.svg', (route) =>
    route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="480"><rect width="120" height="480" fill="teal"/></svg>',
    }),
  );
  await page.evaluate(async () => {
    const path = '/src/store/canvasStore.ts';
    const { default: store } = (await import(path)) as typeof StoreModule;
    store.setState({
      nodes: store.getState().nodes.map((node) =>
        node.id === 'note'
          ? {
              ...node,
              data: {
                ...node.data,
                content: '# Map\n\nIntro\n\n![Tall][pic]\n\n> [pic]: tall.svg',
              },
            }
          : node,
      ),
    });
  });
  const excerpt = shell(page, 'note').locator('[data-note-content-viewport]');
  const tall = excerpt.getByRole('img', { name: 'Tall' });
  await expect
    .poll(() => tall.evaluate((el) => (el as HTMLImageElement).naturalHeight))
    .toBe(480);
  const imageBox = await tall.boundingBox();
  const clip = await excerpt.boundingBox();
  if (!imageBox || !clip) throw new Error('Missing tall image');
  expect(imageBox.width).toBeLessThanOrEqual(clip.width);
  expect(imageBox.height).toBeCloseTo(imageBox.width * 4, 0);
  await expect(excerpt).toHaveCSS('overflow', 'hidden');
  expect(audit.writes).toEqual([]);
  expect(audit.errors).toEqual([]);
});

test('opening another branch does not shrink the GenUI title', async ({
  page,
}) => {
  await mountFrames(page, {
    structure: true,
    regionTitle: 'GenUI',
    contentSize: { width: 100, height: 100 },
  });
  const title = region(page, 'outer').locator('[data-frame-region-title]');
  await expect(region(page, 'other')).toBeVisible();
  await expect(title).toHaveCSS('font-size', '14px');
  await zoomTo(page, 0.52);
  await expect(region(page, 'other')).toHaveCount(0);
  await expect(title).toHaveCSS('font-size', '14px');
});

test('a Frame introduction replaces only the overview directory without moving children', async ({
  page,
}) => {
  const audit = await mountFrames(page, {
    regionTitle: 'Terminal tools',
    intro: '# Terminal tools\n\n**Stay in the terminal**\n\n- Remote approvals',
  });
  const owner = region(page, 'outer');
  await expect(owner.locator('[data-frame-intro] strong')).toHaveText(
    'Stay in the terminal',
  );
  await expect(owner.locator('[data-frame-intro]')).not.toContainText(
    'Terminal tools',
  );
  await expect(owner.locator('[data-frame-region-summary]')).toHaveCount(0);
  await zoomTo(page, 1);
  await expect(owner).toHaveCount(0);
  await expect(
    shell(page, 'outer').locator('[data-frame-header] button'),
  ).toHaveCount(0);
  await zoomTo(page, 0.2);
  await expect(owner.locator('[data-frame-intro]')).toContainText(
    'Remote approvals',
  );
  expect(await page.evaluate(() => window.frameZoomFixture.snapshot())).toEqual(
    audit.snapshot,
  );
  expect(audit.writes).toEqual([]);
});

test('short directories center as one block while entries stay left aligned', async ({
  page,
}) => {
  await mountFrames(page, { regionTitle: 'GenUI' });
  const owner = region(page, 'outer');
  const title = owner.locator('[data-frame-region-title]');
  const summary = owner.locator('[data-frame-region-summary]');
  await expect(summary).toBeVisible();
  const [frame, block, heading, entries] = await Promise.all([
    owner.boundingBox(),
    title.locator('..').boundingBox(),
    title.boundingBox(),
    summary.boundingBox(),
  ]);
  if (!frame || !block || !heading || !entries)
    throw new Error('Missing directory');
  expect(block.width).toBeLessThan(frame.width / 2);
  expect(block.x + block.width / 2).toBeCloseTo(frame.x + frame.width / 2, 0);
  expect(block.y + block.height / 2).toBeCloseTo(frame.y + frame.height / 2, 0);
  expect(heading.x).toBeCloseTo(entries.x, 0);
});

test('a partial obstacle leaves the GenUI heading visible through the move inside', async ({
  page,
}) => {
  const audit = await mountFrames(page, {
    nested: true,
    regionTitle: 'GenUI',
    headingObstacle: true,
  });
  const input = shell(page, 'outer').locator('[data-frame-header] input');
  for (const zoom of [0.3, 0.34, 0.42]) {
    await zoomTo(page, zoom);
    await expect(input).toBeVisible();
    await expect(input).toHaveValue('GenUI');
    const heading = await input.boundingBox();
    const obstacle = await shell(page, 'obstacle').boundingBox();
    if (!heading || !obstacle) throw new Error('Missing heading geometry');
    expect(heading.x + heading.width).toBeLessThan(obstacle.x);
  }
  expect(await page.evaluate(() => window.frameZoomFixture.snapshot())).toEqual(
    audit.snapshot,
  );
});

test('a single-row overview drops the count before clipping a long title', async ({
  page,
}) => {
  await mountFrames(page, {
    narrow: true,
    narrowHeight: 90,
    initialZoom: 0.3,
    regionTitle: 'A very long title which cannot fit in one row',
  });
  const owner = region(page, 'outer');
  await expect(owner.locator('[data-frame-region-title]')).toBeVisible();
  await expect(owner.locator('[data-frame-region-count]')).toHaveCount(0);
});

test('an empty nested Frame uses its interior when the header band is too small', async ({
  page,
}) => {
  await mountFrames(page, { nested: true, initialZoom: 0.25 });
  await page.evaluate(async () => {
    const path = '/src/store/canvasStore.ts';
    const { default: store } = (await import(path)) as typeof StoreModule;
    store.setState({
      nodes: store.getState().nodes.filter((n) => n.id !== 'leaf'),
    });
  });
  const inner = shell(page, 'inner');
  const input = inner.locator('[data-frame-header] input');
  await expect(input).toBeVisible();
  const box = await inner.boundingBox();
  const title = await input.boundingBox();
  if (!box || !title) throw new Error('Missing nested heading');
  expect(title.y).toBeGreaterThanOrEqual(box.y);
  expect(title.y + title.height).toBeLessThanOrEqual(box.y + box.height);
});

test('white Frame and Note boundaries scale with the canvas across takeover', async ({
  page,
}) => {
  await mountFrames(page, { accent: 'white', initialZoom: 1 });
  const frame = shell(page, 'outer');
  const note = shell(page, 'note');
  for (const surface of [frame, note]) {
    const outline = surface.locator('[data-card-outline]');
    expect(
      await outline.evaluate((el) => (el as HTMLElement).style.borderColor),
    ).toBe('var(--edge-default)');
  }
  await zoomTo(page, 0.1);
  const veil = region(page, 'outer').locator('[data-frame-region-veil]');
  for (const surface of [veil, frame]) {
    await expect(surface).toHaveCSS('border-top-left-radius', '80px');
  }
  await expect(veil.locator('[data-card-outline]')).toHaveCSS(
    'border-top-width',
    '1px',
  );
  await expect(frame.locator('[data-card-outline]')).toHaveCount(0);
  // The 28 × 14 screen box forces CSS to clamp both corner axes together.
  await zoomTo(page, 0.02);
  const edge = veil.locator('[data-card-outline]');
  await expect(edge).toHaveCSS('border-radius', '400px');
  expect(await edge.boundingBox()).toEqual(await veil.boundingBox());
});

test('neutral Frame count uses muted text in both themes', async ({ page }) => {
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

for (const [regionTitle, narrowChildCount] of [
  ['Agent', 1],
  ['终端基础设施', 12],
  ['Long title that wraps across multiple rows', 120],
] as const) {
  test(`overview keeps ${narrowChildCount} beside the title and clips within the Frame`, async ({
    page,
  }) => {
    await mountFrames(page, { narrow: true, narrowChildCount, regionTitle });
    await zoomTo(page, 0.32);
    const label = region(page, 'outer').locator('[data-frame-region-label]');
    await expect(label.locator('[data-frame-region-title]')).toHaveText(
      regionTitle,
    );
    await expect(label.locator('[data-frame-region-count]')).toHaveText(
      String(narrowChildCount),
    );
    const badge = label.locator('[data-frame-region-count]');
    await expect(badge).toBeInViewport({ ratio: 1 });
    expect(
      await badge.evaluate((el) => {
        const box = el.getBoundingClientRect();
        const block = el.parentElement?.getBoundingClientRect();
        return (
          !!block &&
          box.top >= block.top &&
          box.bottom <= block.bottom &&
          box.left >= block.left &&
          box.right <= block.right
        );
      }),
    ).toBe(true);
    await expect(badge).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    if (narrowChildCount === 1) {
      await expect(label.locator('[data-frame-region-summary]')).toHaveText(
        '•note',
      );
      const box = await badge.boundingBox();
      expect(box?.width).toBe(16);
      expect(box?.height).toBe(16);
    }
    expect(
      await label.evaluate(
        (el) =>
          el.scrollWidth <= el.clientWidth &&
          el.scrollHeight <= el.clientHeight,
      ),
    ).toBe(true);
  });
}

test('adjacent open Frames keep both Note previews when the camera pans', async ({
  page,
}) => {
  await page.setViewportSize({ width: 3400, height: 900 });
  const audit = await mountFrames(page, { structure: true, initialZoom: 1 });
  for (const x of [1200, 2050]) {
    await page.evaluate(async (x) => {
      await window.frameZoomFixture.rf.setCenter(x, 350, { zoom: 0.54 });
    }, x);
    for (const id of ['note', 'other-note']) {
      const preview = shell(page, id).locator('.ProseMirror');
      await expect(preview).toBeInViewport();
      await expect(preview).toContainText('Existing body text.');
      await expect(preview.locator('strong')).toHaveText('Resume');
      await expect(preview.locator('code')).toHaveText('attach');
      const rows = preview.locator('p');
      const intro = await rows.first().boundingBox();
      const step = await preview.locator('strong').boundingBox();
      if (!intro || !step) throw new Error('Missing Note excerpt geometry');
      expect(step.y).toBeGreaterThan(intro.y + intro.height);
    }
  }
  await zoomTo(page, 0.67);
  for (const id of ['note', 'other-note']) {
    await expect(shell(page, id)).toHaveAttribute('data-lod', 'full');
    await expect(
      shell(page, id).locator('.semantic-lod-content'),
    ).toBeVisible();
  }
  expect(await page.evaluate(() => window.frameZoomFixture.snapshot())).toEqual(
    audit.snapshot,
  );
  expect(audit.writes).toEqual([]);
});

test('a single directory entry wraps under its text, not the bullet', async ({
  page,
}) => {
  const childLabel = 'Research notes and supporting documents';
  await mountFrames(page, {
    narrow: true,
    initialZoom: 0.25,
    regionTitle: 'Index',
    childLabel,
  });
  const entry = region(page, 'outer').locator(
    '[data-frame-region-summary] > span',
  );
  await expect(entry).toHaveText(`•${childLabel}`);
  const positions = await entry.evaluate((el) => {
    const text = el.lastChild;
    const marker = el.firstElementChild;
    if (!text || !marker) throw new Error('Missing directory text or bullet');
    const range = document.createRange();
    range.selectNodeContents(text);
    return {
      marker: marker.getBoundingClientRect().left,
      rows: Array.from(range.getClientRects(), (rect) => rect.left),
    };
  });
  expect(positions.rows.length).toBeGreaterThan(1);
  expect(positions.rows[0]).toBeGreaterThan(positions.marker);
  expect(positions.rows[1]).toBeCloseTo(positions.rows[0], 1);
});

test('single-column overview opens when a title fits before a full preview', async ({
  page,
}) => {
  const audit = await mountFrames(page, { narrow: true });
  for (const [zoom, collapsed] of [
    [0.1, true],
    [0.32, true],
    [0.4, false],
    [0.32, false],
    [0.27, true],
  ] as const) {
    await zoomTo(page, zoom);
    if (collapsed) {
      await expect(
        region(page, 'outer').locator('[data-frame-region-title]'),
      ).toBeVisible();
    } else {
      await expect(region(page, 'outer')).toHaveCount(0);
      await expect(
        shell(page, 'note').locator('.ProseMirror h1'),
      ).toBeVisible();
    }
  }
  expect(await page.evaluate(() => window.frameZoomFixture.snapshot())).toEqual(
    audit.snapshot,
  );
});

test('narrow overviews wrap the title and show more than four child names in complete rows', async ({
  page,
}) => {
  const audit = await mountFrames(page, {
    narrow: true,
    narrowChildCount: 24,
    narrowHeight: 1200,
    regionTitle: '研究资料与工作笔记的整理计划',
    initialZoom: 1,
  });
  await zoomTo(page, 0.27);
  const owner = region(page, 'outer');
  await expect(owner.locator('[data-frame-region-summary]')).toContainText(
    'extra-23',
  );
  await expect(owner.locator('[data-frame-region-title]')).toHaveCSS(
    'font-size',
    '14px',
  );
  await expect(owner.locator('[data-frame-region-title]')).toHaveCSS(
    'font-weight',
    '500',
  );
  await expect(owner.locator('[data-frame-region-summary]')).toHaveCSS(
    'text-align',
    'left',
  );
  const layout = await owner
    .locator('[data-frame-region-title]')
    .evaluate((title) => {
      const block = title.parentElement!;
      const line = parseFloat(getComputedStyle(block).lineHeight);
      return {
        wrapped: title.getClientRects().length > 1,
        rows: block.getBoundingClientRect().height / line,
        limit: Number(getComputedStyle(block).webkitLineClamp),
      };
    });
  expect(layout.wrapped).toBe(true);
  expect(layout.rows).toBeCloseTo(layout.limit, 1);
  expect(layout.rows).toBeGreaterThan(5);
  expect(audit.writes).toEqual([]);
});

test('default Frame overview uses remaining height and keeps screen insets and corners', async ({
  page,
}) => {
  await mountFrames(page, {
    narrow: true,
    narrowChildCount: 24,
    narrowHeight: 1200,
    regionTitle: 'GenUI',
    initialZoom: 1,
  });
  await zoomTo(page, 0.2);
  const owner = region(page, 'outer');
  const summary = owner.locator('[data-frame-region-summary]');
  await expect(summary).toBeVisible();
  await expect(summary.locator(':scope > span')).toHaveCount(24);
  const title = owner.locator('[data-frame-region-title]');
  await expect(title).toHaveCSS('font-size', '14px');
  await expect(title).toHaveCSS('font-weight', '500');
  await expect(summary).toHaveCSS('text-align', 'left');
  const bounds = await owner.boundingBox();
  const text = await summary.boundingBox();
  if (!bounds || !text) throw new Error('Missing overview geometry');
  expect((await title.boundingBox())?.x).toBeCloseTo(text.x, 0);
  expect(text.height).toBeGreaterThan(2 * 16);
  expect(text.x - bounds.x).toBeGreaterThan(9);
  expect(bounds.x + bounds.width - text.x - text.width).toBeGreaterThan(9);
  for (const surface of [
    owner.locator('[data-frame-region-veil]'),
    shell(page, 'outer'),
  ]) {
    await expect(surface).toHaveCSS('border-top-left-radius', '40px');
    await expect(surface.locator('[data-card-outline]')).toHaveCount(0);
  }
});

test('collapsed marks zoom into the Frame without consuming child notifications', async ({
  page,
}) => {
  const audit = await mountFrames(page, { initialZoom: 1 });
  await page.evaluate(async () => {
    const path = '/src/store/acpThreadChangesStore.ts';
    const { useAcpThreadChangesStore } = await import(path);
    useAcpThreadChangesStore.setState({
      byThread: {
        review: ['note', 'office'].map((nodeId) => ({
          id: nodeId,
          nodeId,
          kind: 'create',
          label: nodeId,
          revertDeltas: [],
        })),
      },
    });
  });
  const dots = page.locator('#frame-zoom-fixture [data-unseen-mark]');
  await expect(dots).toHaveCount(2);
  await zoomTo(page, 0.15);
  await expect(dots).toHaveCount(1);
  await expect(dots).toHaveAttribute('data-unseen-mark', 'outer');
  await dots.click();
  await expect(dots).toHaveCount(2);
  await expect(page.locator('[data-unseen-mark="note"]')).toBeVisible();
  await expect(page.locator('[data-unseen-mark="office"]')).toBeVisible();
  expect(audit.writes).toEqual([]);
  expect(audit.errors).toEqual([]);
});

test('Product Hunt overview receives clicks over nested notes until expanded', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/playground/frame-zoom?view=product-hunt');
  await expect(page.locator('.react-flow__node-frame')).toHaveCount(73);
  await expect(page.locator('.react-flow__node-note')).toHaveCount(105);
  const note = page.getByTestId('rf__node-ph-3-1-1-reply');
  await expect(note).toHaveAttribute('inert', '');
  const bounds = await note.boundingBox();
  if (!bounds) throw new Error('Missing covered note geometry');
  const x = bounds.x + bounds.width / 2;
  const y = bounds.y + bounds.height / 2;
  const owner = await page.evaluate(
    ({ x, y }) =>
      document
        .elementFromPoint(x, y)
        ?.closest('.react-flow__node-frame')
        ?.getAttribute('data-id'),
    { x, y },
  );
  expect(owner).toBeTruthy();
  const title = await page
    .locator(`[data-frame-region-owner="${owner}"] [data-frame-region-title]`)
    .innerText();
  await page.mouse.click(x, y);
  await expect(page.getByText(`选中：${title}`, { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '用户反馈', exact: true }).click();
  await expect(note).not.toHaveAttribute('inert', '');
  await note.click();
  await expect(page.getByText('选中：用户反馈', { exact: true })).toBeVisible();
});

test('Frame takeover hides the Question portal until the overview opens', async ({
  page,
}, testInfo) => {
  const audit = await mountFrames(page, {
    question: true,
    contentSize: { width: 550, height: 320 },
  });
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
  // Fit opens at 85% of the viewport width and retains another 15% on exit.
  for (const [zoom, readable, suppressed] of [
    [0.24, true, false],
    [0.2, false, false],
    [0.14, false, true],
    [0.1, false, true],
    [0.099, false, true],
    [0.119, false, true],
    [0.12, false, true],
    [0.22, false, true],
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
      await expect(mark).toHaveCount(0);
    } else {
      await expect(region(page, 'outer')).toHaveCount(0);
      await expect(dot).toHaveCount(0);
      if (!readable) {
        await expect(
          mark.locator('[data-question-takeover-avatar]'),
        ).toBeVisible();
      }
    }
    if (!suppressed)
      await expect(mark).toHaveCSS('opacity', readable ? '0' : '1');
    if (!readable && !suppressed) {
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
      await expect(mark).toHaveCount(0);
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
  // The Frame closes even though the Question is still readable.
  await zoomTo(page, 0.22);
  await expect(card).toHaveCSS('opacity', '1');
  await expect(portal).toHaveCSS('opacity', '0');
  await zoomTo(page, 0.18);
  await expect(card).toHaveCSS('opacity', '0');
  await expect(portal).toHaveCount(0);
  await zoomTo(page, 0.3);
  await expect(card).toHaveCSS('opacity', '1');
  await expect(portal).toHaveCSS('opacity', '0');
  expect(audit.writes).toEqual([]);
  expect(audit.errors).toEqual([]);
});

test('region takeover preserves same-accent Text and Note structure and dims only internal edges', async ({
  page,
}, testInfo) => {
  const audit = await mountFrames(page, { structure: true, initialZoom: 1 });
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
  expect(noteBorder).toBe('rgba(0, 0, 0, 0)');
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
  await zoomTo(page, 1);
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
  expect(labelBox.width).toBeCloseTo(frameBox.width, 1);
  expect(labelBox.x + labelBox.width).toBeLessThanOrEqual(
    frameBox.x + frameBox.width + 0.1,
  );
  expect(labelBox.y + labelBox.height).toBeLessThanOrEqual(
    frameBox.y + frameBox.height + 0.1,
  );
  await zoomTo(page, 0.52);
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

test('Frame region replaces mixed child content, retains footprints and edges, and restores with hysteresis', async ({
  page,
}, testInfo) => {
  const audit = await mountFrames(page);
  await zoomTo(page, 1);
  await expect(region(page, 'outer')).toHaveCount(0);
  // A narrow Office card used to be forced into a summary even at 100%.
  await expect(shell(page, 'office')).toHaveAttribute('data-lod', 'full');
  await expect(
    shell(page, 'office').locator('[data-office-content]'),
  ).toBeVisible();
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
    if (id === 'note')
      await expect(shell(page, id).locator('.ProseMirror')).toHaveCount(0);
    else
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
  await expect(label.locator('[data-frame-region-title]')).toHaveCSS(
    'font-size',
    '14px',
  );
  await expect(label.locator('[data-frame-region-title]')).toHaveCSS(
    'line-height',
    '18px',
  );
  await expect(
    region(page, 'outer').locator('[data-frame-region-count]'),
  ).toHaveCount(1);
  const positions = await page.evaluate(() => {
    const frame = document
      .querySelector('#frame-zoom-fixture .react-flow__node[data-id="outer"]')
      ?.getBoundingClientRect();
    const label = document
      .querySelector('#frame-zoom-fixture [data-frame-region-title]')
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
  await zoomTo(page, 1);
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
    // Sweep through the far zoom range in both directions.
    const down = Array.from({ length: 40 }, (_, i) => (99 - i) / 1000);
    const up = Array.from({ length: 60 }, (_, i) => (60 + i) / 1000);
    for (const zoom of [...down, ...up]) {
      await zoomTo(page, zoom);
      const owners = page.locator(
        '#frame-zoom-fixture [data-frame-region-owner]',
      );
      await expect(owners).toHaveCount(1);
      await expect(owners).toBeVisible();
      const title = owners.locator('[data-frame-region-title]');
      await expect(title).toHaveCSS('font-size', '14px');
      expect(
        await owners.locator('[data-frame-region-label]').evaluate((el) => {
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

test('same-color nested Frame keeps the Note tint when collapsed', async ({
  page,
}) => {
  await mountFrames(page, { nested: true, initialZoom: 1 });
  const background = (id: string) =>
    shell(page, id).evaluate((el) => getComputedStyle(el).backgroundColor);
  const tint = await background('leaf');
  expect(await background('outer')).not.toBe(tint);
  await expect(shell(page, 'inner')).toHaveCSS('background-color', tint);
  await zoomTo(page, 0.32);
  await expect(
    region(page, 'inner').locator('[data-frame-region-veil] > div'),
  ).toHaveCSS('background-color', tint);
});

test('visible outer Frame owns nested labels; a smaller scale keeps the parent overview', async ({
  page,
}) => {
  const audit = await mountFrames(page, { nested: true });
  await zoomTo(page, 0.32);
  await expect(region(page, 'inner')).toBeVisible();
  await expect(region(page, 'outer')).toHaveCount(0);
  await zoomTo(page, 0.28);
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
  await zoomTo(page, 0.32);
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
