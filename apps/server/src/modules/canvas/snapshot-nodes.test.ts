// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { Resvg } from '@resvg/resvg-wasm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  bundledResvgWasmPath,
  clusterToSvg,
  ensureResvgReady,
  filterSketchStrokes,
  renderInkOcrRaster,
  snapshotNodesToArtifacts,
  type ContextImage,
} from './snapshot-nodes.js';

import type { CanvasNode } from '@huabu/shared/canvas-engine';

const storage = vi.hoisted(() => ({
  readNode: vi.fn(),
  readArtifact: vi.fn(),
  headArtifact: vi.fn(),
  putArtifact: vi.fn(),
}));
vi.mock('../storage/index.js', () => ({
  space: () => ({
    nodes: { read: storage.readNode },
    artifacts: {
      read: storage.readArtifact,
      head: storage.headArtifact,
      put: storage.putArtifact,
    },
  }),
}));

// Minimal 1x1 transparent PNG so we can verify the data URL embed
// without bringing real image bytes into the test.
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489' +
    '0000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

describe('bundledResvgWasmPath', () => {
  it('converts a Windows file URL without duplicating the drive prefix', () => {
    expect(
      bundledResvgWasmPath(
        'file:///C:/Program%20Files/Huabu/resources/server/server.js',
        'win32',
      ),
    ).toBe('C:\\Program Files\\Huabu\\resources\\server\\resvg-bg.wasm');
  });
});

function makeImageNode(opts: {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  parentId?: string;
}): CanvasNode {
  return {
    id: opts.id,
    type: 'image',
    position: { x: opts.x, y: opts.y },
    ...(opts.parentId ? { parentId: opts.parentId } : {}),
    measured: { width: opts.w, height: opts.h },
    style: { width: opts.w, height: opts.h },
    data: { type: 'image' },
  };
}

type SketchStroke = {
  id?: string;
  points: number[][];
  color?: string;
  size?: number;
};

function makeSketch(opts: {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  parentId?: string;
  strokes?: SketchStroke[];
}): CanvasNode {
  // Real on-disk shape: the canvas engine (`CREATE_NODES`) writes size
  // into `style.width` / `style.height`; ReactFlow may also write
  // `measured` at render time. `data.initialSize` is the author-time
  // canonical size used to normalize stroke coordinates.
  return {
    id: opts.id,
    type: 'sketch',
    position: { x: opts.x, y: opts.y },
    ...(opts.parentId ? { parentId: opts.parentId } : {}),
    style: { width: opts.w, height: opts.h },
    data: {
      type: 'sketch',
      initialSize: { width: opts.w, height: opts.h },
      strokes: opts.strokes ?? [
        {
          points: [
            [10, 10, 0.5],
            [20, 20, 0.5],
            [30, 10, 0.5],
          ],
          color: 'red',
          size: 4,
        },
      ],
    },
  };
}

describe('clusterToSvg', () => {
  it('interleaves images and sketch nodes by explicit paint order, retaining stroke order', () => {
    const sketch = makeSketch({
      id: 'ink',
      x: 0,
      y: 0,
      w: 100,
      h: 100,
      strokes: [
        {
          points: [
            [0, 0],
            [20, 20],
          ],
          color: '#123456',
        },
        {
          points: [
            [0, 10],
            [20, 30],
          ],
          color: '#654321',
        },
      ],
    });
    const context: ContextImage[] = [
      {
        node: makeImageNode({ id: 'image', x: 0, y: 0, w: 100, h: 100 }),
        resolvedSrc: 'image.png',
        bytes: TINY_PNG,
        mimeType: 'image/png',
        width: 100,
        height: 100,
      },
    ];
    const below =
      clusterToSvg([sketch], context, 1280, { paintOrder: ['ink', 'image'] })
        ?.svg ?? '';
    const above =
      clusterToSvg([sketch], context, 1280, { paintOrder: ['image', 'ink'] })
        ?.svg ?? '';
    expect(below.indexOf('<path')).toBeGreaterThan(0);
    expect(below.indexOf('<path')).toBeLessThan(below.indexOf('<image'));
    expect(above.indexOf('<image')).toBeLessThan(above.indexOf('<path'));
    expect(below.indexOf('#123456')).toBeLessThan(below.indexOf('#654321'));
    expect(clusterToSvg([sketch], context)?.svg).toBe(above);
    expect(() =>
      clusterToSvg([sketch], context, 1280, { paintOrder: ['ink'] }),
    ).toThrow('incomplete');
  });
  it('crops the OCR profile to painted strokes while preserving the default profile', () => {
    const sketch = makeSketch({ id: 'ink', x: 0, y: 0, w: 10000, h: 10000 });
    const built = clusterToSvg([sketch], [], 2048, {
      cropToStrokes: true,
      scale: 2,
      strokeColor: 'black',
    });
    expect(built?.width).toBe(120);
    expect(built?.height).toBe(100);
    expect(built?.svg).toContain('fill="black"');
    expect(built?.svg).not.toContain('fill="red"');
    expect(built?.svg).toContain('fill="#ffffff"');
    expect(clusterToSvg([sketch])?.width).toBe(1280);
  });

  describe('snapshotNodesToArtifacts paint order', () => {
    beforeEach(() => {
      const artifacts = new Map<string, Buffer>();
      storage.readNode.mockImplementation(async () => ({
        record: { src: 'image.png' },
      }));
      storage.readArtifact.mockImplementation(async () => TINY_PNG);
      storage.headArtifact.mockImplementation(async (key: string) =>
        artifacts.has(key) ? { size: artifacts.get(key)?.length } : null,
      );
      storage.putArtifact.mockReset();
      storage.putArtifact.mockImplementation(
        async (key: string, bytes: Buffer) => {
          artifacts.set(key, bytes);
        },
      );
    });

    it('ignores request order but invalidates cached pixels after an authoritative reorder', async () => {
      const a = makeSketch({ id: 'a', x: 0, y: 0, w: 100, h: 100 });
      const b = makeSketch({
        id: 'b',
        x: 0,
        y: 0,
        w: 100,
        h: 100,
        strokes: [
          {
            points: [
              [10, 10],
              [20, 20],
              [30, 10],
            ],
            color: 'black',
            size: 8,
          },
        ],
      });
      const first = await snapshotNodesToArtifacts(
        { canvasId: 'test', nodeIds: ['b', 'a'] },
        [a, b],
      );
      const repeated = await snapshotNodesToArtifacts(
        { canvasId: 'test', nodeIds: ['a', 'b'] },
        [a, b],
      );
      expect(repeated).toEqual(first);
      expect(storage.putArtifact).toHaveBeenCalledTimes(1);
      const reordered = await snapshotNodesToArtifacts(
        { canvasId: 'test', nodeIds: ['a', 'b'] },
        [b, a],
      );
      expect(reordered[0].src).not.toBe(first[0].src);
      expect(storage.putArtifact).toHaveBeenCalledTimes(2);
      expect(storage.putArtifact.mock.calls[0][1]).not.toEqual(
        storage.putArtifact.mock.calls[1][1],
      );
    });

    it('uses the same image/ink order for a nested Frame and explicit reversed selection', async () => {
      const outer: CanvasNode = {
        id: 'outer',
        type: 'frame',
        position: { x: 20, y: 20 },
        data: {},
      };
      const inner: CanvasNode = {
        id: 'inner',
        type: 'frame',
        parentId: 'outer',
        position: { x: 30, y: 30 },
        data: {},
      };
      const ink = makeSketch({
        id: 'ink',
        parentId: 'inner',
        x: 0,
        y: 0,
        w: 100,
        h: 100,
      });
      const image = makeImageNode({
        id: 'image',
        parentId: 'inner',
        x: 0,
        y: 0,
        w: 100,
        h: 100,
      });
      const nodes = [outer, inner, ink, image];
      const expanded = await snapshotNodesToArtifacts(
        { canvasId: 'test', nodeIds: ['outer'] },
        nodes,
      );
      const selected = await snapshotNodesToArtifacts(
        { canvasId: 'test', nodeIds: ['image', 'ink'] },
        nodes,
      );
      expect(selected).toEqual(expanded);
      expect(storage.putArtifact).toHaveBeenCalledTimes(1);
      const reordered = await snapshotNodesToArtifacts(
        { canvasId: 'test', nodeIds: ['outer'] },
        [outer, inner, image, ink],
      );
      expect(reordered[0].src).not.toBe(expanded[0].src);
    });
  });

  it('produces a sketch-only SVG when no contextImages are given', () => {
    // Without explicit backdrops, the snapshot is strokes-only —
    // even if the canvas has neighbouring images, they are never
    // automatically pulled in. The composite path only kicks in
    // when the caller actively passes a ContextImage.
    const sketch = makeSketch({ id: 'sk1', x: 50, y: 50, w: 100, h: 100 });
    const built = clusterToSvg([sketch]);
    expect(built).not.toBeNull();
    expect(built!.svg).not.toContain('<image');
    expect(built!.svg).toContain('<path');
    // viewBox = sketch rect + CLUSTER_PADDING (16) on every side:
    //   x [50..150] y [50..150] → viewBox x=34 y=34 w=132 h=132.
    expect(built!.svg).toMatch(/viewBox="34 34 132 132"/);
  });

  it('composites a passed-in backdrop image under the strokes', () => {
    const sketch = makeSketch({ id: 'sk1', x: 50, y: 50, w: 100, h: 100 });
    const imageNode = makeImageNode({
      id: 'img1',
      x: 80,
      y: 80,
      w: 200,
      h: 200,
    });
    const context: ContextImage[] = [
      {
        node: imageNode,
        resolvedSrc: 'cat.png',
        bytes: TINY_PNG,
        mimeType: 'image/png',
        width: 200,
        height: 200,
      },
    ];
    const built = clusterToSvg([sketch], context);
    expect(built).not.toBeNull();
    const svg = built!.svg;
    expect(svg).toContain('<image');
    expect(svg).toContain('href="data:image/png;base64,');
    expect(svg).toContain(TINY_PNG.toString('base64'));
    // Backdrop is placed at the image's on-canvas rect.
    expect(svg).toContain('x="80"');
    expect(svg).toContain('y="80"');
    expect(svg).toContain('width="200"');
    expect(svg).toContain('height="200"');
    // viewBox unions the sketch and the backdrop:
    //   sketch [50..150]x[50..150], image [80..280]x[80..280]
    //   union  [50..280]x[50..280] + padding 16 → x=34 y=34 w=262 h=262
    expect(svg).toMatch(/viewBox="34 34 262 262"/);
    // Strokes still render on top of the backdrop.
    expect(svg).toContain('<path');
  });

  it('unions the viewBox across multiple sketches in the same cluster', () => {
    // Sketch A: [50..150]x[50..150]; Sketch B: [200..300]x[80..180].
    // Union: x [50..300] y [50..180] → +padding 16 →
    //   viewBox x=34 y=34 w=282 h=162.
    const a = makeSketch({ id: 'a', x: 50, y: 50, w: 100, h: 100 });
    const b = makeSketch({ id: 'b', x: 200, y: 80, w: 100, h: 100 });
    const built = clusterToSvg([a, b]);
    expect(built).not.toBeNull();
    expect(built!.svg).toMatch(/viewBox="34 34 282 162"/);
  });

  it('returns null when the cluster has no strokes AND no backdrops (avoids 1x1 placeholder PNG)', () => {
    const empty = makeSketch({
      id: 'sk0',
      x: 50,
      y: 50,
      w: 100,
      h: 100,
      strokes: [],
    });
    const built = clusterToSvg([empty]);
    expect(built).toBeNull();
  });

  it('renders an image-only cluster (backdrops without any strokes)', () => {
    // A cluster that holds only image members — produced by the
    // unified clustering path when two nearby images get bucketed
    // together without any sketch — must still raster, otherwise
    // the caller would silently drop the merged result.
    const imageA = makeImageNode({
      id: 'imgA',
      x: 0,
      y: 0,
      w: 100,
      h: 100,
    });
    const imageB = makeImageNode({
      id: 'imgB',
      x: 200,
      y: 50,
      w: 100,
      h: 100,
    });
    const context: ContextImage[] = [
      {
        node: imageA,
        resolvedSrc: 'a.png',
        bytes: TINY_PNG,
        mimeType: 'image/png',
        width: 100,
        height: 100,
      },
      {
        node: imageB,
        resolvedSrc: 'b.png',
        bytes: TINY_PNG,
        mimeType: 'image/png',
        width: 100,
        height: 100,
      },
    ];
    // No sketches passed — only backdrops.
    const built = clusterToSvg([], context);
    expect(built).not.toBeNull();
    const svg = built!.svg;
    // Both backdrops embedded, no stroke paths.
    expect(svg).not.toContain('<path');
    expect(svg.match(/<image/g)?.length).toBe(2);
    // viewBox unions both image rects:
    //   A [0..100]x[0..100], B [200..300]x[50..150]
    //   union [0..300]x[0..150] + padding 16 → x=-16 y=-16 w=332 h=182
    expect(svg).toMatch(/viewBox="-16 -16 332 182"/);
  });

  it('respects maxEdge: a 2000-px-wide cluster downscales to fit', () => {
    // 2000 px sketch with default CLUSTER_PADDING=16 → vbW=2032.
    // Passing maxEdge=512 should yield a render width of
    //   round(2032 * 512/2032) = 512.
    const big = makeSketch({ id: 'big', x: 0, y: 0, w: 2000, h: 1000 });
    const built = clusterToSvg([big], [], 512);
    expect(built).not.toBeNull();
    expect(built!.width).toBe(512);
    expect(built!.svg).toContain('width="512"');
  });
});

describe('renderInkOcrRaster', () => {
  it('renders only selected strokes without modifying the captured nodes', async () => {
    const selected = {
      id: 'selected',
      points: [
        [10, 10],
        [20, 20],
      ],
      color: 'white',
    };
    const ink = makeSketch({
      id: 'ink',
      x: 0,
      y: 0,
      w: 100,
      h: 100,
      strokes: [
        selected,
        {
          id: 'unselected',
          points: [
            [90, 90],
            [99, 99],
          ],
        },
      ],
    });
    const nodes = [
      ink,
      makeImageNode({ id: 'image', x: -100, y: -100, w: 1000, h: 1000 }),
      makeSketch({ id: 'other-ink', x: 300, y: 200, w: 100, h: 100 }),
    ];
    const before = structuredClone(nodes);
    const subsets = [{ nodeId: 'ink', strokeIds: ['selected'] }];
    const result = await renderInkOcrRaster(nodes, subsets);
    const expected = await renderInkOcrRaster(
      [
        makeSketch({
          id: 'ink',
          x: 0,
          y: 0,
          w: 100,
          h: 100,
          strokes: [selected],
        }),
      ],
      subsets,
    );
    expect(result).toEqual(expected);
    expect(result.png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    expect(result.png.readUInt32BE(16)).toBe(result.width);
    expect(result.png.readUInt32BE(20)).toBe(result.height);
    expect(result.originNodeIds).toEqual(['ink']);
    expect(nodes).toEqual(before);
  });

  it('uses absolute frame coordinates for selected Ink', async () => {
    const strokes = [
      {
        id: 's',
        points: [
          [10, 10],
          [20, 20],
        ],
      },
    ];
    const first = makeSketch({ id: 'a', x: 0, y: 0, w: 100, h: 100, strokes });
    const second = makeSketch({
      id: 'b',
      x: 0,
      y: 0,
      w: 100,
      h: 100,
      strokes,
      parentId: 'frame',
    });
    const frame: CanvasNode = {
      id: 'frame',
      type: 'frame',
      position: { x: 200, y: 100 },
      data: {},
    };
    const subsets = ['a', 'b'].map((nodeId) => ({
      nodeId,
      strokeIds: ['s'],
    }));
    const result = await renderInkOcrRaster([first, second, frame], subsets);
    expect(result).toEqual(
      await renderInkOcrRaster(
        [
          first,
          { ...second, parentId: undefined, position: { x: 200, y: 100 } },
        ],
        subsets,
      ),
    );
    expect(result.width).toBeGreaterThan(result.height);
  });

  it('rejects empty or stale stroke selections', async () => {
    const nodes = [makeSketch({ id: 'ink', x: 0, y: 0, w: 100, h: 100 })];
    for (const strokeIds of [[], ['gone']]) {
      await expect(
        renderInkOcrRaster(nodes, [{ nodeId: 'ink', strokeIds }]),
      ).rejects.toThrow();
    }
  });

  it('pads thin selections without exceeding the longest-edge cap', async () => {
    const nodes = [
      makeSketch({
        id: 'ink',
        x: 0,
        y: 0,
        w: 10000,
        h: 100,
        strokes: [
          {
            id: 'line',
            points: [
              [0, 10],
              [9999, 10],
            ],
          },
        ],
      }),
    ];
    const raster = await renderInkOcrRaster(nodes, [
      { nodeId: 'ink', strokeIds: ['line'] },
    ]);
    expect(raster.width).toBe(2048);
    expect(raster.height).toBe(50);
  });
});

describe('filterSketchStrokes', () => {
  const threeStrokeSketch = (): CanvasNode =>
    makeSketch({
      id: 'sk',
      x: 0,
      y: 0,
      w: 100,
      h: 100,
      strokes: [
        { id: 'a', points: [[0, 0, 0.5]], color: 'red', size: 4 },
        { id: 'b', points: [[1, 1, 0.5]], color: 'blue', size: 4 },
        { id: 'c', points: [[2, 2, 0.5]], color: 'green', size: 4 },
      ],
    });

  const strokeIds = (n: CanvasNode): string[] =>
    ((n.data as { strokes?: { id: string }[] }).strokes ?? []).map((s) => s.id);

  it('keeps only the requested subset, preserving order', () => {
    const out = filterSketchStrokes(threeStrokeSketch(), new Set(['a', 'c']));
    expect(strokeIds(out)).toEqual(['a', 'c']);
  });

  it('rejects a filter that matches nothing instead of rendering the whole sketch', () => {
    expect(() =>
      filterSketchStrokes(threeStrokeSketch(), new Set(['zzz'])),
    ).toThrow('The stroke selection may be stale');
  });

  it('returns the node unchanged when the filter covers every stroke', () => {
    const node = threeStrokeSketch();
    const out = filterSketchStrokes(node, new Set(['a', 'b', 'c']));
    expect(out).toBe(node);
  });

  it('does not mutate the original node', () => {
    const node = threeStrokeSketch();
    filterSketchStrokes(node, new Set(['b']));
    expect(strokeIds(node)).toEqual(['a', 'b', 'c']);
  });
});

describe('the renderer after a snapshot', () => {
  // Its WebAssembly memory, which holds any image embedded in the SVG, is
  // released only by free(); a render that does not leaks its input for good.
  beforeEach(() => {
    storage.readNode.mockReset();
    storage.readArtifact.mockReset();
    storage.headArtifact.mockReset();
    storage.putArtifact.mockReset();
  });

  it('is freed after a sketch cluster is rendered', async () => {
    const freed = vi.spyOn(Resvg.prototype, 'free');
    try {
      await snapshotNodesToArtifacts(
        { canvasId: 'test', nodeIds: ['memory-sketch'] },
        [makeSketch({ id: 'memory-sketch', x: 0, y: 0, w: 120, h: 80 })],
      );
      expect(storage.putArtifact).toHaveBeenCalledTimes(1);
      expect(freed).toHaveBeenCalledTimes(1);
    } finally {
      freed.mockRestore();
    }
  });

  it('is freed after an image is shrunk', async () => {
    await ensureResvgReady();
    const source = new Resvg(
      '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="400"><rect width="600" height="400" fill="#336699"/></svg>',
    );
    const drawn = source.render();
    const wide = Buffer.from(drawn.asPng());
    drawn.free();
    source.free();
    storage.readNode.mockResolvedValue({ record: { src: 'wide.png' } });
    storage.readArtifact.mockImplementation(async (name: string) =>
      name === 'wide.png' ? wide : null,
    );

    const freed = vi.spyOn(Resvg.prototype, 'free');
    try {
      const out = await snapshotNodesToArtifacts(
        { canvasId: 'test', nodeIds: ['memory-image'], maxPixels: 256 },
        [makeImageNode({ id: 'memory-image', x: 0, y: 0, w: 600, h: 400 })],
      );
      // The longest edge was cut to the cap, so the resize path really ran.
      expect(out[0].src).toBe('wide-resized-256.png');
      expect(freed).toHaveBeenCalledTimes(1);
    } finally {
      freed.mockRestore();
    }
  });
});
