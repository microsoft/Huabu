// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { executeOnServer } from './canvas-executor.js';
import { NodeSourceError } from './import-node-src.js';
import {
  MAX_AGENT_PAGE_BYTES,
  MAX_AGENT_PAGE_INLINE_BYTES,
  inlineDataBytes,
} from './web-page-limits.js';
import { createCanvas } from '../storage/compatibility/canvas.js';
import { getCanvasStore, space } from '../storage/index.js';
import { setWorkspacePath } from '../workspace.js';

const CANVAS = 'c-limits';
let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'huabu-web-limits-'));
  setWorkspacePath(tmp);
  createCanvas(CANVAS);
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const base64 = (bytes: number) => Buffer.alloc(bytes, 7).toString('base64');

/** A page like the one that stalled production: ~2 MB, 37 inline images. */
function pageWithInlineImages(count = 37, bytesEach = 46_000): string {
  const images = Array.from(
    { length: count },
    (_, i) =>
      `<figure><img alt="n${i}" src="data:image/png;base64,${base64(bytesEach)}"></figure>`,
  ).join('\n');
  return `<!doctype html><html><body><h1>Map</h1>${images}</body></html>`;
}

async function putArtifact(key: string, html: string) {
  await space(CANVAS).artifacts.put(key, Buffer.from(html));
}

function seedWebNode(src: string, content: string) {
  getCanvasStore(CANVAS).write({
    canvasId: CANVAS,
    title: null,
    version: 1,
    state: {
      nodes: [
        {
          id: 'node-page',
          type: 'web',
          position: { x: 0, y: 0 },
          data: { label: 'Page', src },
        },
      ],
      edges: [],
    },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  getCanvasStore(CANVAS).writeNode('node-page', {
    nodeId: 'node-page',
    type: 'web',
    label: 'Page',
    content,
    src,
  });
}

const agentExecute = (
  commands: Parameters<typeof executeOnServer>[0]['commands'],
) =>
  executeOnServer({
    canvasId: CANVAS,
    commands,
    originator: { source: 'agent' },
    agentCovers: true,
    publish: false,
  });

const createPage = (src: string) => [
  {
    type: 'CREATE_NODES' as const,
    nodes: [
      {
        nodeType: 'web' as const,
        data: { src, label: 'New page' },
        position: { x: 0, y: 0 },
      },
    ],
  },
];

describe('inlineDataBytes', () => {
  it('counts data: URIs in markup, CSS and script, and nothing else', () => {
    const uri = `data:image/png;base64,${'A'.repeat(100)}`;
    const source = `<img src="${uri}"><div style="background:url('${uri}')"></div><script>const x = "${uri}";</script> data is fine`;
    expect(inlineDataBytes(source)).toBe(uri.length * 3);
    expect(inlineDataBytes('<p>plain page</p>')).toBe(0);
  });

  it('counts DATA: and Data: URIs too', () => {
    const uri = `Data:image/png;base64,${'A'.repeat(50)}`;
    expect(
      inlineDataBytes(`<img src="${uri}"><img src="${uri.toUpperCase()}">`),
    ).toBe(uri.length * 2);
  });

  it('counts base64 wrapped across lines inside a quoted attribute', () => {
    const wrapped = `data:image/png;base64,\n${'A'.repeat(76)}\n${'B'.repeat(76)}\n`;
    expect(inlineDataBytes(`<img src="${wrapped}">`)).toBe(wrapped.length);
  });

  it('stays linear on text that only looks like the start of a data URI', () => {
    const started = performance.now();
    expect(inlineDataBytes('data:image/png;'.repeat(400_000))).toBe(0);
    expect(inlineDataBytes('data:'.repeat(1_000_000))).toBe(0);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe('agent web pages — size limits', () => {
  it('refuses a ~2 MB page with 37 inline images and says how to retry', async () => {
    const html = pageWithInlineImages();
    expect(html.length).toBeGreaterThan(2_000_000);
    expect(inlineDataBytes(html)).toBeGreaterThan(MAX_AGENT_PAGE_INLINE_BYTES);
    await putArtifact('artifact-map.html', html);

    const error = await agentExecute(createPage('artifact-map.html')).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(NodeSourceError);
    const message = (error as Error).message;
    expect(message).toContain('inline data');
    expect(message).toContain('nothing changed');
    expect(message).toContain('uploaded files');
    expect(getCanvasStore(CANVAS).read()?.state.nodes).toHaveLength(0);
  });

  it('refuses a page over the total size even without inline data', async () => {
    await putArtifact(
      'artifact-huge.html',
      `<p>${'x'.repeat(MAX_AGENT_PAGE_BYTES)}</p>`,
    );
    await expect(
      agentExecute(createPage('artifact-huge.html')),
    ).rejects.toThrow(/over the 8 MiB limit/);
  });

  it('refuses an oversized data: src', async () => {
    const src = `data:text/html;base64,${base64(MAX_AGENT_PAGE_INLINE_BYTES)}`;
    await expect(agentExecute(createPage(src))).rejects.toThrow(/data: src is/);
  });

  it('keeps the node and its content when an update is refused', async () => {
    await putArtifact('artifact-old.html', '<h1>Old page</h1>');
    seedWebNode('artifact-old.html', '# Old page\n\nkept body');
    await putArtifact('artifact-new.html', pageWithInlineImages());

    await expect(
      agentExecute([
        {
          type: 'MERGE_NODE_DATA',
          patches: [
            { nodeId: 'node-page', patch: { src: 'artifact-new.html' } },
          ],
        },
      ]),
    ).rejects.toThrow(NodeSourceError);

    const record = (await space(CANVAS).nodes.read('node-page'))?.record;
    expect(record?.src).toBe('artifact-old.html');
    expect(record?.content).toBe('# Old page\n\nkept body');
    const stored = getCanvasStore(CANVAS).read()?.state.nodes as {
      data?: { src?: string };
    }[];
    expect(stored[0]?.data?.src).toBe('artifact-old.html');
  });

  it('accepts ordinary pages: small, with some inline images, or large markup', async () => {
    await putArtifact('artifact-small.html', '<h1>Dashboard</h1>');
    await putArtifact(
      'artifact-icons.html',
      pageWithInlineImages(8, 20_000), // ~213 KB of inline data
    );
    await putArtifact(
      'artifact-big-markup.html',
      `<ul>${'<li>row</li>'.repeat(400_000)}</ul>`, // ~4.8 MB, no inline data
    );
    for (const key of [
      'artifact-small.html',
      'artifact-icons.html',
      'artifact-big-markup.html',
    ]) {
      const out = await agentExecute(createPage(key));
      expect(out.results.every((r) => r.applied)).toBe(true);
    }
  });

  it('checks a batch naming many heavy pages and refuses it', async () => {
    const html = pageWithInlineImages(14, 46_000);
    const keys = Array.from({ length: 12 }, (_, i) => `artifact-b${i}.html`);
    for (const key of keys) await putArtifact(key, html);
    const commands = keys.map((key) => createPage(key)[0]!);
    await expect(agentExecute(commands)).rejects.toThrow(NodeSourceError);
  });

  it('applies the limits to an /api/canvas artifact address too', async () => {
    await putArtifact('artifact-alias.html', pageWithInlineImages());
    await expect(
      agentExecute(
        createPage(`/api/canvas/${CANVAS}/artifact/artifact-alias.html`),
      ),
    ).rejects.toThrow(NodeSourceError);
    await putArtifact('artifact-fine.html', '<h1>fine</h1>');
    const out = await agentExecute(
      createPage(`/api/canvas/${CANVAS}/artifact/artifact-fine.html`),
    );
    expect(out.results.every((r) => r.applied)).toBe(true);
  });
});
