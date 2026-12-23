// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import { frameVisualMetricsForSize } from './frameDesign';
import { getFrameHeaderMetrics } from './frameHeaderMetrics';
import {
  farFrameRegionPresentation,
  frameRevealZoom,
  frameSelectionChanges,
  frameRegionContentBox,
  FRAME_ZOOM_THRESHOLDS,
  prepareFrameLayout,
  resolveFrameZoom,
} from './frameZoom';

import type { Node } from '@xyflow/react';

const node = (
  id: string,
  type: string,
  width: number,
  height: number,
  parentId?: string,
): Node => ({
  id,
  type,
  parentId,
  position: { x: 20, y: 64 },
  style: { width, height },
  data: { label: id },
});

const AT_ENTER = FRAME_ZOOM_THRESHOLDS.enter;
const ACTIVE_ZOOM = AT_ENTER - 0.001;
const AT_EXIT = FRAME_ZOOM_THRESHOLDS.exit;
const RETAINED_ZOOM = AT_EXIT - 0.001;

describe('Frame region takeover', () => {
  it('requires 32 screen pixels of child height and retains the open branch down to that floor', () => {
    const nodes = [
      node('root', 'frame', 1200, 500),
      {
        ...node('short', 'web', 600, 100, 'root'),
        domAttributes: { inert: true },
      },
    ];
    const area = { width: 2000, height: 1200 };
    const threshold = frameRevealZoom(nodes, ['short'], area);
    expect(threshold).toBeCloseTo(0.32 / 0.85);
    const open = resolveFrameZoom(nodes, threshold, undefined, area);
    expect(open.suppressed.has('short')).toBe(false);
    expect(
      resolveFrameZoom(nodes, 0.321, open, area).suppressed.has('short'),
    ).toBe(false);
    expect(
      resolveFrameZoom(nodes, 0.319, open, area).suppressed.has('short'),
    ).toBe(true);
  });

  it('stops at the exposed parent when an outer Frame is in its retention band', () => {
    const nodes = [
      node('outer', 'frame', 1000, 800),
      node('inner', 'frame', 300, 300, 'outer'),
      {
        ...node('leaf', 'note', 400, 200, 'inner'),
        domAttributes: { inert: true },
      },
    ];
    const area = { width: 1600, height: 900 };
    expect(frameRevealZoom(nodes, ['inner', 'leaf'], area)).toBeCloseTo(
      110 / 400 / 0.85,
    );
    expect(frameRevealZoom(nodes, ['inner'], area)).toBe(0);
  });

  it('includes empty root Frames in outside heading collision checks', () => {
    const empty = node('empty', 'frame', 500, 300);
    const obstacle = {
      ...node('note', 'note', 500, 100),
      position: { x: 20, y: -40 },
    };
    const state = resolveFrameZoom([empty, obstacle], 0.2, undefined, {
      width: 1600,
      height: 900,
    });
    expect(state.stages.get('empty')).toBe('expanded');
    expect(state.headingObstacles.get('empty')).toEqual([
      { left: 0, right: 500 },
    ]);
  });

  it('selects the visible owner once for covered nodes and retained strokes', () => {
    const nodes = [
      node('root', 'frame', 900, 700),
      node('inner', 'frame', 400, 320, 'root'),
      { ...node('note', 'note', 200, 180, 'inner'), selected: true },
      node('ink', 'sketch', 200, 180, 'inner'),
      { ...node('outside', 'note', 200, 180), selected: true },
    ];
    const state = resolveFrameZoom(nodes, 0.1, undefined, {
      width: 1600,
      height: 900,
    });
    expect(frameSelectionChanges(nodes, ['ink'], state)).toEqual({
      changes: [
        { type: 'select', id: 'note', selected: false },
        { type: 'select', id: 'root', selected: true },
      ],
      clearLasso: true,
    });
    expect(
      frameSelectionChanges(
        nodes.filter((n) => !n.selected),
        ['ink'],
        state,
      ),
    ).toEqual({
      changes: [{ type: 'select', id: 'root', selected: true }],
      clearLasso: true,
    });
  });

  it('exposes neighboring branches together', () => {
    const nodes = [
      node('a', 'frame', 920, 400),
      node('first', 'note', 430, 320, 'a'),
      { ...node('b', 'frame', 920, 400), position: { x: 960, y: 64 } },
      node('second', 'note', 430, 320, 'b'),
    ];
    const viewport = { width: 1631, height: 867 };
    const first = resolveFrameZoom(nodes, 0.55, undefined, viewport);
    expect(first.suppressed.size).toBe(0);
    expect(first.stages.get('a')).toBe('expanded');
    expect(first.stages.get('b')).toBe('expanded');
  });

  it('reuses the child size budget across camera changes and refreshes it on resize', () => {
    const nodes = [
      node('topic', 'frame', 1200, 600),
      node('note', 'note', 430, 320, 'topic'),
    ];
    const area = { width: 2000, height: 1200 };
    const layout = prepareFrameLayout(nodes);
    const far = resolveFrameZoom(nodes, 0.29, undefined, area, layout);
    expect(far.visible.has('topic')).toBe(true);
    const near = resolveFrameZoom(nodes, 0.36, far, area, layout);
    expect(near.suppressed.has('note')).toBe(false);
    const resized = [
      nodes[0],
      { ...nodes[1], measured: { width: 240, height: 320 } },
    ];
    expect(
      resolveFrameZoom(resized, 0.45, near, area).visible.has('topic'),
    ).toBe(true);
  });

  it('keeps readable grandchildren collected until their parent becomes the reading layer', () => {
    const nodes = [
      node('research', 'frame', 2600, 1000),
      node('orca', 'frame', 1900, 900, 'research'),
      node('communication', 'frame', 924, 404, 'orca'),
      node('inbox', 'note', 430, 320, 'communication'),
    ];
    const area = { width: 1440, height: 900 };
    const research = resolveFrameZoom(nodes, 0.13, undefined, area);
    expect(research.regionByNode.get('inbox')).toBe('orca');
    expect(research.stages.get('orca')).toBe('overview');
    const orca = resolveFrameZoom(nodes, 0.28, research, area);
    expect(orca.stages.get('research')).toBe('expanded');
    expect(orca.regionByNode.get('inbox')).toBe('communication');
    expect(orca.stages.get('communication')).toBe('overview');
    const communication = resolveFrameZoom(nodes, 1.4, orca, area);
    expect(communication.suppressed.has('inbox')).toBe(false);
    expect(resolveFrameZoom(nodes, 0.11, communication, area).visible).toEqual(
      research.visible,
    );
  });

  it('reveals four modules together and uses spare height for wrapped summaries', () => {
    const nodes = [
      node('research', 'frame', 2612, 976),
      node('orca', 'frame', 1912, 892, 'research'),
      ...Array.from({ length: 4 }, (_, i) => [
        node(`module-${i}`, 'frame', 924, 404, 'orca'),
        node(`note-${i}`, 'note', 430, 320, `module-${i}`),
      ]).flat(),
      node('inbox', 'frame', 430, 320, 'module-2'),
      node('report', 'note', 183, 230, 'inbox'),
      node('other', 'frame', 1228, 314),
      node('other-note', 'note', 380, 230, 'other'),
    ];
    const state = resolveFrameZoom(nodes, 0.28, undefined, {
      width: 1628,
      height: 800,
    });
    expect(state.stages.get('orca')).toBe('expanded');
    expect(state.stages.get('research')).toBe('expanded');
    const modules = ['module-0', 'module-1', 'module-2', 'module-3'];
    expect(state.stages.get('other')).toBe('overview');
    const closer = resolveFrameZoom(nodes, 0.52, state, {
      width: 1639,
      height: 800,
    });
    const preview = resolveFrameZoom(nodes, 0.69, closer, {
      width: 1631,
      height: 867,
    });
    const expanded = resolveFrameZoom(nodes, 1.45, preview, {
      width: 1639,
      height: 800,
    });
    for (const id of modules) {
      expect(state.visible.has(id)).toBe(true);
      expect(closer.stages.get(id)).toBe('expanded');
      expect(preview.stages.get(id)).toBe('expanded');
      expect(expanded.stages.get(id)).toBe('expanded');
    }
    expect(closer.suppressed.has('note-1')).toBe(false);
    expect(closer.regionByNode.get('report')).toBe('inbox');
    expect(preview.suppressed.has('note-1')).toBe(false);
    expect(preview.regionByNode.get('report')).toBe('inbox');
    expect(expanded.suppressed.has('note-1')).toBe(false);
    expect(state.regionByNode.get('note-0')).toBe('module-0');
    expect(state.stages.get('module-0')).toBe('overview');
  });

  it('keeps a visible directory when zooming into a larger sibling', () => {
    const nodes = [
      node('topic', 'frame', 2800, 1200),
      node('large', 'frame', 1500, 1000, 'topic'),
      node('large-note', 'note', 700, 600, 'large'),
      {
        ...node('small', 'frame', 790, 900, 'topic'),
        position: { x: 1600, y: 64 },
      },
      node('small-note', 'note', 320, 300, 'small'),
    ];
    const area = { width: 1200, height: 800 };
    const before = resolveFrameZoom(nodes, 0.25, undefined, area);
    expect(before.visible.has('small')).toBe(true);
    expect(before.stages.get('small')).toBe('overview');
    const after = resolveFrameZoom(nodes, 0.3, before, area);
    expect(after.stages.get('large')).toBe('expanded');
    expect(after.visible.has('small')).toBe(true);
    expect(after.regionByNode.get('small-note')).toBe('small');
    expect(after.stages.get('small')).toBe('overview');
  });

  it('stops at each overview and resolves unequal siblings locally in either direction', () => {
    const nodes = [
      node('tiny-note', 'note', 120, 80, 'small'),
      node('large-note', 'note', 400, 240, 'large'),
      node('large', 'frame', 900, 500, 'root'),
      node('small', 'frame', 450, 300, 'root'),
      node('root', 'frame', 1500, 800),
    ];
    const area = { width: 1600, height: 900 };
    const far = resolveFrameZoom(nodes, 0.1, undefined, area);
    expect([...far.stages]).toEqual([['root', 'overview']]);
    expect(far.regionByNode.get('tiny-note')).toBe('root');
    const mid = resolveFrameZoom(nodes, 0.55, far, area);
    expect(mid.stages.get('large')).toBe('expanded');
    expect(mid.stages.get('small')).toBe('overview');
    expect(mid.regionByNode.get('tiny-note')).toBe('small');
    expect(mid.suppressed.has('large-note')).toBe(false);
    const near = resolveFrameZoom(nodes, 1.8, mid, area);
    expect(near.visible.size).toBe(0);
    expect(resolveFrameZoom(nodes, 0.55, near, area).visible).toEqual(
      mid.visible,
    );
    expect(resolveFrameZoom(nodes, 0.1, near, area).stages).toEqual(far.stages);
  });

  it('advances the two open levels independently of neighbouring topics', () => {
    const nodes = [
      node('research', 'frame', 2600, 1000),
      node('orca', 'frame', 1900, 900, 'research'),
      node('communication', 'frame', 924, 404, 'orca'),
      node('inbox', 'frame', 430, 320, 'communication'),
      node('report', 'note', 183, 236, 'inbox'),
      { ...node('other', 'frame', 1000, 400), position: { x: 2800, y: 0 } },
      node('other-note', 'note', 380, 230, 'other'),
    ];
    const area = { width: 1440, height: 900 };
    const modules = resolveFrameZoom(nodes, 0.3, undefined, area);
    expect(modules.stages.get('research')).toBe('expanded');
    expect(modules.stages.get('orca')).toBe('expanded');
    expect(modules.visible.has('communication')).toBe(true);
    expect(modules.regionByNode.get('report')).toBe('communication');
    expect(modules.regionByNode.get('other-note')).toBe('other');
    const inbox = resolveFrameZoom(nodes, 1.2, modules, area);
    expect(inbox.stages.get('communication')).toBe('expanded');
    expect(inbox.stages.get('inbox')).toBe('expanded');
    expect(inbox.suppressed.has('report')).toBe(false);
    expect(resolveFrameZoom(nodes, 0.25, inbox, area).stages).toEqual(
      modules.stages,
    );
  });

  it('keeps small Notes readable when a large sibling Frame opens', () => {
    const nodes = [
      node('research', 'frame', 2600, 1000),
      node('orca', 'frame', 1900, 900, 'research'),
      node('module', 'frame', 924, 404, 'orca'),
      node('comparison', 'note', 540, 360, 'research'),
      node('idea', 'note', 420, 310, 'research'),
    ];
    const area = { width: 1440, height: 900 };
    const far = resolveFrameZoom(nodes, 0.23, undefined, area);
    expect(far.stages.get('research')).toBe('expanded');
    expect(far.suppressed.has('comparison')).toBe(false);
    expect(far.suppressed.has('idea')).toBe(false);
    const mid = resolveFrameZoom(nodes, 0.4, far, area);
    expect(mid.suppressed.has('comparison')).toBe(false);
    expect(mid.suppressed.has('idea')).toBe(false);
  });

  it('only collects obstacles while the expanded root heading is outside', () => {
    const area = { width: 1400, height: 900 };
    const frame = node('topic', 'frame', 1000, 400);
    const child = node('child', 'note', 600, 420, 'topic');
    const neighbour = {
      ...node('loose', 'note', 500, 220),
      position: { x: 100, y: -178 },
    };
    const free = {
      ...node('other', 'frame', 1000, 400),
      position: { x: 1200, y: 64 },
    };
    const nodes = [
      frame,
      child,
      neighbour,
      free,
      node('second', 'note', 600, 420, 'other'),
    ];
    const before = JSON.stringify(nodes);
    const map = resolveFrameZoom(nodes, 0.34, undefined, area);
    expect(map.visible.size).toBe(0);
    expect(map.suppressed.has('child')).toBe(false);
    expect(map.suppressed.has('second')).toBe(false);
    expect(map.headingObstacles.get('topic')).toEqual([
      { left: 80, right: 580 },
    ]);
    expect(map.headingObstacles.has('other')).toBe(false);
    const focused = resolveFrameZoom(nodes, 0.34, map, {
      width: 400,
      height: 900,
    });
    expect(focused.suppressed.has('child')).toBe(false);
    expect(focused.headingObstacles.get('topic')).toBe(
      map.headingObstacles.get('topic'),
    );
    expect(resolveFrameZoom(nodes, 0.42, map, area).headingObstacles.size).toBe(
      0,
    );
    expect(
      resolveFrameZoom(
        nodes.map((n) => (n === neighbour ? { ...n, hidden: true } : n)),
        0.34,
        map,
        area,
      ).headingObstacles.size,
    ).toBe(0);
    expect(JSON.stringify(nodes)).toBe(before);
  });

  it('shows the parent, then module names, then cards as each level becomes readable', () => {
    const nodes = [
      node('Harness', 'frame', 1800, 1200),
      node('Context', 'frame', 640, 500, 'Harness'),
      node('Compaction', 'note', 400, 300, 'Context'),
      node('Tools', 'frame', 640, 500, 'Harness'),
      node('Search', 'note', 400, 300, 'Tools'),
      node('Other', 'frame', 1200, 800),
      node('Wide', 'note', 900, 600, 'Other'),
    ];
    const area = { width: 1400, height: 900 };
    const far = resolveFrameZoom(nodes, 0.13, undefined, area);
    expect(far.regionByNode.get('Compaction')).toBe('Harness');
    const middle = resolveFrameZoom(nodes, 0.32, far, area);
    expect([...middle.visible]).toEqual(['Context', 'Tools']);
    expect(middle.suppressed.has('Wide')).toBe(false);
    expect(middle.regionByNode.get('Compaction')).toBe('Context');
    expect(middle.stages.get('Context')).toBe('overview');
    const summary = resolveFrameZoom(nodes, 0.42, middle, area);
    expect(summary.stages.get('Context')).toBe('expanded');
    expect(summary.suppressed.has('Compaction')).toBe(false);
    const near = resolveFrameZoom(nodes, 0.55, summary, area);
    expect(near.suppressed.size).toBe(0);
    expect(resolveFrameZoom(nodes, 0.27, near, area).visible).toEqual(
      middle.visible,
    );
  });

  it('opens when a majority fits one title row without space for a description', () => {
    const nodes = [
      node('topic', 'frame', 1600, 500),
      node('wide', 'note', 600, 200, 'topic'),
      node('short', 'note', 400, 120, 'topic'),
      node('narrow', 'note', 200, 200, 'topic'),
    ];
    const area = { width: 2400, height: 1200 };
    const far = resolveFrameZoom(nodes, 0.32, undefined, area);
    expect(far.visible.has('topic')).toBe(true);
    const open = resolveFrameZoom(nodes, 0.4, far, area);
    expect(open.suppressed.size).toBe(0);
    expect(resolveFrameZoom(nodes, 0.36, open, area).visible.size).toBe(0);
    expect(resolveFrameZoom(nodes, 0.27, open, area).visible.has('topic')).toBe(
      true,
    );
  });

  it('moves uneven siblings together and retains each level across small reversals', () => {
    const nodes = [
      node('topic', 'frame', 2200, 800),
      node('small', 'note', 300, 300, 'topic'),
      node('typical', 'note', 400, 300, 'topic'),
      node('large', 'note', 800, 300, 'topic'),
    ];
    const area = { width: 3000, height: 1500 };
    let state = resolveFrameZoom(nodes, 0.24, undefined, area);
    expect(state.visible.has('topic')).toBe(true);
    for (const zoom of [0.52, 0.43, 1.2, 1.1, 0.8, 0.55]) {
      state = resolveFrameZoom(nodes, zoom, state, area);
      expect(state.stages.get('topic')).toBe('expanded');
      for (const child of nodes.slice(1)) {
        expect(state.suppressed.has(child.id)).toBe(false);
      }
    }
  });

  it('reveals fitted large Frames below 10% without exposing smaller sibling regions', () => {
    const nodes = [
      node('large', 'frame', 10000, 5000),
      node('child', 'note', 400, 300, 'large'),
      node('small', 'frame', 1500, 900),
      node('other', 'note', 400, 300, 'small'),
    ];
    const area = { width: 1000, height: 700 };
    const far = resolveFrameZoom(nodes, 0.06, undefined, area);
    expect(far.suppressed.has('child')).toBe(true);
    const fit = resolveFrameZoom(nodes, 0.09, far, area);
    expect([...fit.suppressed]).toEqual(['other']);
    const retained = resolveFrameZoom(nodes, 0.075, fit, area);
    expect(retained.suppressed.has('child')).toBe(false);
    expect(
      resolveFrameZoom(nodes, 0.065, retained, area).suppressed.has('child'),
    ).toBe(true);
  });

  it('uses the configured 10% entry and 12% exit band', () => {
    expect(FRAME_ZOOM_THRESHOLDS).toMatchObject({
      enter: 0.1,
      exit: 0.12,
    });
  });

  it('exposes actual visible region ownership for internal versus cross-region edges', () => {
    const nodes = [
      node('a', 'frame', 1400, 700),
      node('b', 'frame', 1400, 700),
      node('text', 'text', 300, 100, 'a'),
      node('note', 'note', 400, 320, 'a'),
      node('other', 'note', 400, 320, 'b'),
      node('outside', 'note', 400, 320),
    ];
    const state = resolveFrameZoom(nodes, ACTIVE_ZOOM);
    expect(state.regionByNode.get('text')).toBe('a');
    expect(state.regionByNode.get('note')).toBe('a');
    expect(state.regionByNode.get('a')).toBe('a');
    expect(state.regionByNode.get('other')).toBe('b');
    expect(state.regionByNode.has('outside')).toBe(false);
    expect(resolveFrameZoom(nodes, AT_EXIT, state).regionByNode.size).toBe(0);
  });

  it('matches the shared screen budgets and never replaces children with an invisible name', () => {
    expect(
      farFrameRegionPresentation(200, 49, ACTIVE_ZOOM, false),
    ).toMatchObject({
      visible: true,
      fontSize: 14,
      lineHeight: 18,
      lines: 1,
    });
    expect(
      farFrameRegionPresentation(200, 48, ACTIVE_ZOOM, false),
    ).toMatchObject({
      active: true,
      visible: false,
      fallbackVisible: true,
    });
    expect(
      farFrameRegionPresentation(27.9, 100, RETAINED_ZOOM, true),
    ).toMatchObject({
      visible: false,
      fallbackVisible: true,
    });
    expect(
      farFrameRegionPresentation(28, 100, RETAINED_ZOOM, true),
    ).toMatchObject({
      visible: true,
    });
    expect(
      farFrameRegionPresentation(74, 70, RETAINED_ZOOM, true),
    ).toMatchObject({
      visible: true,
      lines: 2,
    });
  });

  it('promotes a marginal nested Frame but keeps it as a best-effort root fallback', () => {
    const inner = node('inner', 'frame', 260, 700);
    const leaf = node('leaf', 'note', 200, 300, 'inner');
    expect([...resolveFrameZoom([inner, leaf], ACTIVE_ZOOM).visible]).toEqual([
      'inner',
    ]);

    const outer = node('outer', 'frame', 1400, 1000);
    inner.parentId = 'outer';
    expect([
      ...resolveFrameZoom([outer, inner, leaf], ACTIVE_ZOOM).visible,
    ]).toEqual(['outer']);
  });

  it('uses the rendered content box for root fallback and standalone playground regions', () => {
    const visual = frameVisualMetricsForSize(440, 728);
    const header = getFrameHeaderMetrics(
      20,
      440,
      visual.titleFontSize,
      visual.headerInset,
    );
    const box = frameRegionContentBox(728 * 0.06, 0.06, header, 16);
    expect(box.availableWidth).toBeCloseTo(24.72);
    expect(box.availableHeight).toBeCloseTo(42.12);
    expect(box.lines).toBe(2);
    const layout = farFrameRegionPresentation(
      440 * 0.06,
      728 * 0.06,
      0.06,
      false,
      header,
    );
    expect(layout.visible).toBe(false);
    expect(layout.fallbackVisible).toBe(true);

    const nodes = [
      node('frame', 'frame', 440, 728),
      node('note', 'note', 240, 180, 'frame'),
    ];
    const state = resolveFrameZoom(nodes, 0.06);
    expect(state.visible.has('frame')).toBe(
      layout.visible || layout.fallbackVisible,
    );
    expect(state.suppressed.has('note')).toBe(true);
    expect(resolveFrameZoom(nodes, AT_EXIT, state).visible.size).toBe(0);
  });

  it('does not claim fallback when the actual header leaves less than one line', () => {
    const header = {
      left: 20,
      top: 500,
      height: 29,
      fontSize: 24,
      maxWidth: 412,
    };
    const layout = farFrameRegionPresentation(26.4, 43.68, 0.06, false, header);
    expect(frameRegionContentBox(43.68, 0.06, header, 16).lines).toBe(0);
    expect(layout.fallbackVisible).toBe(false);
  });

  it('uses all complete lines that fit instead of imposing a fixed line cap', () => {
    for (const [height, lines] of [
      [69, 2],
      [70, 2],
      [90, 3],
      [99, 3],
      [100, 4],
      [200, 9],
      [448, 23],
    ]) {
      expect(
        farFrameRegionPresentation(200, height, RETAINED_ZOOM, true),
      ).toMatchObject({
        visible: true,
        fontSize: 14,
        lineHeight: 18,
        lines,
      });
    }
  });

  it('keeps single-column Frames readable across a useful zoom range before fit fallback', () => {
    const nodes = [
      node('frame', 'frame', 440, 728),
      node('note', 'note', 400, 644, 'frame'),
    ];
    let state = resolveFrameZoom(nodes, 0.14);
    expect(state.visible.size).toBe(0);
    expect(resolveFrameZoom(nodes, AT_ENTER, state).visible.size).toBe(0);
    for (const zoom of [ACTIVE_ZOOM, 0.07]) {
      state = resolveFrameZoom(nodes, zoom, state);
      expect(state.visible.has('frame')).toBe(true);
      const layout = farFrameRegionPresentation(
        440 * zoom,
        728 * zoom,
        zoom,
        true,
      );
      expect(layout.maxWidth).toBeGreaterThanOrEqual(8);
      expect(layout.fontSize).toBe(14);
    }
    expect(resolveFrameZoom(nodes, 0.069, state).visible.has('frame')).toBe(
      true,
    );
    expect([...resolveFrameZoom(nodes, 0.06, state).visible]).toEqual([
      'frame',
    ]);
    expect(resolveFrameZoom(nodes, 0.02, state).suppressed.size).toBe(0);
    expect(resolveFrameZoom(nodes, AT_EXIT, state).suppressed.size).toBe(0);
  });

  it('uses viewport zoom, preserves geometry, and starts from normal presentation', () => {
    const nodes = [
      node('frame', 'frame', 1400, 700),
      node('small', 'note', 100, 100, 'frame'),
      node('large', 'web', 400, 320, 'frame'),
    ];
    const before = JSON.stringify(nodes);
    let state = resolveFrameZoom(nodes, 0.14);
    expect(state.visible.size).toBe(0);
    state = resolveFrameZoom(nodes, AT_ENTER, state);
    expect(state.visible.size).toBe(0);
    state = resolveFrameZoom(nodes, ACTIVE_ZOOM, state);
    expect([...state.visible]).toEqual(['frame']);
    expect([...state.suppressed]).toEqual(['small', 'large']);
    state = resolveFrameZoom(nodes, RETAINED_ZOOM, state);
    expect(state.visible.has('frame')).toBe(true);
    expect(resolveFrameZoom(nodes, AT_EXIT, state).suppressed.size).toBe(0);
    expect(JSON.stringify(nodes)).toBe(before);
  });

  it('switches differently sized content at the same scale and ignores hidden child Frames', () => {
    for (const [width, height] of [
      [100, 40],
      [400, 320],
      [1200, 900],
    ]) {
      const nodes = [
        node('frame', 'frame', 1800, 1200),
        node('child', 'note', width, height, 'frame'),
        { ...node('hidden', 'frame', 1800, 1200, 'frame'), hidden: true },
      ];
      expect(resolveFrameZoom(nodes, 0.24).visible.size).toBe(0);
      expect(resolveFrameZoom(nodes, AT_ENTER).visible.size).toBe(0);
      const active = resolveFrameZoom(nodes, ACTIVE_ZOOM);
      expect([...active.visible]).toEqual(['frame']);
      expect(
        resolveFrameZoom(nodes, RETAINED_ZOOM, active).visible.has('frame'),
      ).toBe(true);
      expect(resolveFrameZoom(nodes, AT_EXIT, active).visible.size).toBe(0);
    }
  });

  it('hands off at actual title fit, with recovery margin and no gap', () => {
    const nodes = [
      node('outer', 'frame', 1600, 1200),
      node('inner', 'frame', 440, 728, 'outer'),
      node('leaf', 'note', 400, 644, 'inner'),
    ];
    let state = resolveFrameZoom(nodes, ACTIVE_ZOOM);
    expect([...state.visible]).toEqual(['inner']);
    for (const zoom of [0.07]) {
      state = resolveFrameZoom(nodes, zoom, state);
      expect([...state.visible]).toEqual(['inner']);
    }
    state = resolveFrameZoom(nodes, 0.067, state);
    expect([...state.visible]).toEqual(['outer']);
    expect(resolveFrameZoom(nodes, 0.069, state).visible.has('outer')).toBe(
      true,
    );
    expect([...resolveFrameZoom(nodes, 0.067).visible]).toEqual(['outer']);
    expect([...resolveFrameZoom(nodes, 0.072, state).visible]).toEqual([
      'inner',
    ]);
  });

  it('aggregates three levels progressively and ignores large mixed non-Frame children', () => {
    const nodes = [
      node('outer', 'frame', 4000, 2600),
      node('middle', 'frame', 1800, 1200, 'outer'),
      node('inner', 'frame', 800, 700, 'middle'),
      node('leaf', 'note', 400, 300, 'inner'),
      node('mixed', 'note', 1600, 1000, 'outer'),
    ];
    const inner = resolveFrameZoom(nodes, ACTIVE_ZOOM);
    expect([...inner.visible]).toEqual(['inner']);
    const middle = resolveFrameZoom(nodes, 0.069, inner);
    expect([...middle.visible]).toEqual(['middle']);
    expect(middle.suppressed.has('mixed')).toBe(false);
    const outer = resolveFrameZoom(nodes, 0.039, middle);
    expect([...outer.visible]).toEqual(['outer']);
    expect(outer.suppressed.has('mixed')).toBe(true);
    expect([...resolveFrameZoom(nodes, 0.06, outer).visible]).toEqual([
      'middle',
    ]);
    expect([...resolveFrameZoom(nodes, RETAINED_ZOOM, outer).visible]).toEqual([
      'inner',
    ]);
  });

  it('promotes a failing measured branch atomically even if a larger sibling still fits', () => {
    const nodes = [
      node('outer', 'frame', 2400, 1600),
      node('small', 'frame', 400, 600, 'outer'),
      {
        ...node('large', 'frame', 400, 300, 'outer'),
        measured: { width: 1200, height: 800 },
      },
      node('smallLeaf', 'note', 200, 100, 'small'),
      node('largeLeaf', 'note', 200, 100, 'large'),
    ];
    expect(resolveFrameZoom(nodes, AT_ENTER).visible.has('outer')).toBe(false);
    const initial = resolveFrameZoom(nodes, ACTIVE_ZOOM);
    expect([...initial.visible]).toEqual(['small', 'large']);
    const state = resolveFrameZoom(nodes, 0.079, initial);
    expect([...state.visible]).toEqual(['outer']);
    expect(state.suppressed.has('large')).toBe(true);
  });

  it('skips an unfit intermediate Frame to the nearest fitting ancestor independent of node order', () => {
    const nodes = [
      node('outer', 'frame', 1800, 1000),
      node('middle', 'frame', 440, 400, 'outer'),
      node('inner', 'frame', 400, 300, 'middle'),
      node('leaf', 'note', 200, 100, 'inner'),
    ];
    expect([...resolveFrameZoom(nodes, ACTIVE_ZOOM).visible]).toEqual([
      'outer',
    ]);
    expect([
      ...resolveFrameZoom([...nodes].reverse(), ACTIVE_ZOOM).visible,
    ]).toEqual(['outer']);
    expect(resolveFrameZoom(nodes, 0.01).suppressed.size).toBe(0);
  });

  it('does not promote when a long title is merely truncated, or when the intermediate Frame is unfit but descendants fit', () => {
    const nodes = [
      node('outer', 'frame', 1800, 1000),
      node('middle', 'frame', 100, 100, 'outer'),
      {
        ...node('inner', 'frame', 800, 700, 'middle'),
        data: { label: 'Long title '.repeat(100) },
      },
      node('leaf', 'note', 200, 100, 'inner'),
    ];
    expect([...resolveFrameZoom(nodes, ACTIVE_ZOOM).visible]).toEqual([
      'inner',
    ]);
  });

  it('paints a region above its descendant band but below the next unrelated node', () => {
    const nodes = [
      { ...node('frame', 'frame', 1400, 700), zIndex: 2 },
      { ...node('child', 'note', 200, 200, 'frame'), zIndex: 3 },
      { ...node('sibling', 'note', 200, 200), zIndex: 4 },
    ];
    expect(resolveFrameZoom(nodes, ACTIVE_ZOOM).regionZ.get('frame')).toBe(3);
    nodes[1].zIndex = 10;
    expect(resolveFrameZoom(nodes, ACTIVE_ZOOM).regionZ.get('frame')).toBe(10);
  });

  it('gives the outer visible Frame priority and restores a nested region independently', () => {
    const nodes = [
      node('outer', 'frame', 1800, 1000),
      node('inner', 'frame', 800, 700, 'outer'),
      node('leaf', 'note', 200, 200, 'inner'),
    ];
    const inner = resolveFrameZoom(nodes, ACTIVE_ZOOM);
    expect([...inner.visible]).toEqual(['inner']);
    expect([...inner.suppressed]).toEqual(['leaf']);
    const outer = resolveFrameZoom(nodes, 0.069, inner);
    expect([...outer.visible]).toEqual(['outer']);
    expect([...outer.suppressed]).toEqual(['inner', 'leaf']);
    expect([...resolveFrameZoom(nodes, RETAINED_ZOOM, outer).visible]).toEqual([
      'inner',
    ]);
    expect([...resolveFrameZoom(nodes, 0.03, outer).visible]).toEqual([
      'outer',
    ]);
    expect(resolveFrameZoom(nodes, 0.01, outer).suppressed.size).toBe(0);
  });

  it('handles empty, missing, hidden and deleted Frames without stale suppression', () => {
    const frame = node('frame', 'frame', 1400, 700);
    const child = node('child', 'note', 200, 200, 'frame');
    const state = resolveFrameZoom([frame, child], ACTIVE_ZOOM);
    expect(state.visible.has('frame')).toBe(true);
    for (const nodes of [
      [frame],
      [child],
      [{ ...frame, hidden: true }, child],
      [{ ...frame, data: { contentMissing: true } }, child],
      [frame, { ...child, hidden: true }],
    ]) {
      expect(resolveFrameZoom(nodes, ACTIVE_ZOOM, state).visible.size).toBe(0);
      expect(resolveFrameZoom(nodes, ACTIVE_ZOOM, state).suppressed.size).toBe(
        0,
      );
    }
  });

  it('ignores content resize, fits measured Frame bounds, and recomputes on reparent independent of node order', () => {
    const frame = node('frame', 'frame', 1400, 700);
    const child = node('child', 'note', 200, 200, 'frame');
    const state = resolveFrameZoom([child, frame], ACTIVE_ZOOM);
    expect(state.suppressed.has('child')).toBe(true);
    expect(
      resolveFrameZoom(
        [frame, { ...child, measured: { width: 800, height: 800 } }],
        AT_ENTER,
        state,
      ).visible.size,
    ).toBe(1);
    expect(
      resolveFrameZoom(
        [{ ...frame, measured: { width: 100, height: 100 } }, child],
        AT_ENTER,
        state,
      ).visible.size,
    ).toBe(0);
    expect(
      resolveFrameZoom(
        [frame, { ...child, parentId: undefined }],
        AT_ENTER,
        state,
      ).visible.size,
    ).toBe(0);
  });
});
