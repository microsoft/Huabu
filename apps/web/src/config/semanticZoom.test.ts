// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import {
  LOCAL_PAGE_READING_THRESHOLDS,
  REMOTE_PAGE_READING_THRESHOLDS,
  resolveFarLabelLayout,
  resolveNodePresentation,
  SEMANTIC_ZOOM_CONFIG,
  type NodePresentationMode,
} from './semanticZoom';

describe('three-layer node presentation', () => {
  const enter = SEMANTIC_ZOOM_CONFIG.minimalZoom.enter;
  const exit = SEMANTIC_ZOOM_CONFIG.minimalZoom.exit;
  const belowEnter = enter - 0.0001;
  const belowExit = exit - 0.0001;

  describe.each(['note', 'pdf', 'web', 'office'])('%s labels', (nodeType) => {
    it.each([
      [80, 80],
      [400, 80],
      [400, 320],
      [2000, 1600],
    ])('uses shared 25/28 percent hysteresis at %sx%s', (width, height) => {
      expect(SEMANTIC_ZOOM_CONFIG.minimalZoomByType[nodeType]).toBeUndefined();
      expect(SEMANTIC_ZOOM_CONFIG.nodeLOD[nodeType]?.minimal).toBe('minimal');
      let mode: NodePresentationMode = 'overview';
      for (const [zoom, expected] of [
        [0.28, 'overview'],
        [0.26, 'overview'],
        [0.25, 'overview'],
        [0.2499, 'minimal'],
        [0.25, 'minimal'],
        [0.2799, 'minimal'],
        [0.28, 'overview'],
        [0.26, 'overview'],
      ] as const) {
        mode = resolveNodePresentation(
          zoom,
          width * zoom,
          height * zoom,
          mode,
          false,
          nodeType,
        );
        expect(mode).toBe(expected);
      }
    });
  });

  it('preserves the Video playback 20/24 percent hysteresis', () => {
    let mode: NodePresentationMode = 'overview';
    for (const [zoom, expected] of [
      [0.24, 'overview'],
      [0.2, 'overview'],
      [0.1999, 'minimal'],
      [0.2, 'minimal'],
      [0.2399, 'minimal'],
      [0.24, 'overview'],
      [0.22, 'overview'],
    ] as const) {
      mode = resolveNodePresentation(
        zoom,
        400 * zoom,
        300 * zoom,
        mode,
        false,
        'video',
      );
      expect(mode).toBe(expected);
    }
  });

  it('uses the shared 25% entry and 28% exit band', () => {
    expect(SEMANTIC_ZOOM_CONFIG.minimalZoom).toEqual({
      enter: 0.25,
      exit: 0.28,
    });
  });

  it.each([
    [80, 80],
    [400, 80],
    [400, 320],
    [2000, 1600],
  ])('uses identical zoom hysteresis at %sx%s', (width, height) => {
    let mode: NodePresentationMode = 'overview';
    for (const [zoom, expected] of [
      [exit, 'overview'],
      [enter, 'overview'],
      [belowEnter, 'minimal'],
      [enter, 'minimal'],
      [belowExit, 'minimal'],
      [exit, 'overview'],
    ] as const) {
      mode = resolveNodePresentation(
        zoom,
        width * zoom,
        height * zoom,
        mode,
        false,
      );
      expect(mode).toBe(expected);
    }
    expect(
      resolveNodePresentation(
        (enter + exit) / 2,
        width,
        height,
        'overview',
        false,
      ),
    ).toBe('overview');
  });

  it.each([
    [559, 360, 'overview', 'overview'],
    [560, 359, 'overview', 'overview'],
    [560, 360, 'overview', 'reading'],
    [800, 200, 'overview', 'overview'],
    [200, 800, 'overview', 'overview'],
    [480, 300, 'reading', 'reading'],
    [479, 500, 'reading', 'overview'],
    [800, 299, 'reading', 'overview'],
    [99, 800, 'reading', 'overview'],
    [700, 500, 'minimal', 'reading'],
    [800, 79, 'overview', 'overview'],
    [800, 80, 'overview', 'overview'],
    [800, 95, 'minimal', 'overview'],
    [800, 96, 'minimal', 'overview'],
  ] as const)(
    'resolves %sx%s from %s to %s',
    (width, height, previous, expected) => {
      expect(resolveNodePresentation(1, width, height, previous)).toBe(
        expected,
      );
    },
  );

  it('does not flicker while resizing inside either hysteresis band', () => {
    let mode: NodePresentationMode = 'overview';
    for (const width of [560, 550, 500, 480, 520]) {
      mode = resolveNodePresentation(1, width, 400, mode);
      expect(mode).toBe('reading');
    }
    mode = resolveNodePresentation(1, 470, 400, mode);
    for (const width of [480, 500, 559]) {
      mode = resolveNodePresentation(1, width, 400, mode);
      expect(mode).toBe('overview');
    }
  });

  it('lets far zoom override even reader-sized geometry', () => {
    expect(resolveNodePresentation(belowEnter, 1000, 800, 'reading')).toBe(
      'minimal',
    );
    expect(resolveNodePresentation(exit, 1000, 800, 'minimal')).toBe('reading');
  });

  it('opts Office into minimal without requiring a reading renderer', () => {
    expect(SEMANTIC_ZOOM_CONFIG.nodeLOD.office).toEqual({
      full: 'full',
      minimal: 'minimal',
    });
    for (const previous of ['minimal', 'overview', 'reading'] as const) {
      expect(resolveNodePresentation(1, 700, 500, previous, false)).toBe(
        'overview',
      );
      expect(
        resolveNodePresentation(belowEnter, 800, 79, previous, false),
      ).toBe('minimal');
    }
    expect(resolveNodePresentation(belowExit, 110, 800, 'minimal', false)).toBe(
      'minimal',
    );
    expect(
      resolveNodePresentation(belowExit, 110, 800, 'overview', false),
    ).toBe('overview');
  });
});

describe('far-label inner screen-space fit', () => {
  it('subtracts only the shared insets, not another border', () => {
    expect(resolveFarLabelLayout(100, 80)).toEqual({
      availableWidth: 88,
      availableHeight: 68,
      horizontalInset: 6,
      verticalInset: 6,
      lines: 4,
      labelRetained: true,
    });
  });

  it.each([
    [-10, -10, 0, 0, 0, false],
    [12, 12, 12, 12, 0, false],
    [200, 12.9, 188, 12.9, 0, false],
    [200, 15.9, 188, 15.9, 0, false],
    [200, 16, 188, 16, 1, true],
    [200, 20, 188, 16, 1, true],
    [200, 27.9, 188, 16, 1, true],
    [50, 28, 38, 16, 1, true],
    [11.9, 100, 11.9, 88, 5, false],
    [12, 100, 12, 88, 5, true],
    [23.9, 100, 12, 88, 5, true],
    [24, 100, 12, 88, 5, true],
    [35.9, 100, 23.9, 88, 5, true],
    [100, 37.9, 88, 25.9, 1, true],
    [100, 44, 88, 32, 2, true],
    [100, 59.9, 88, 47.9, 2, true],
    [100, 60, 88, 48, 3, true],
    [100, 500, 88, 488, 30, true],
  ] as const)(
    'fits %sx%s inner bounds',
    (width, height, availableWidth, availableHeight, lines, labelRetained) => {
      const layout = resolveFarLabelLayout(width, height);
      expect(layout.availableWidth).toBeCloseTo(availableWidth);
      expect(layout.availableHeight).toBeCloseTo(availableHeight);
      expect(layout.lines).toBe(lines);
      expect(layout.labelRetained).toBe(labelRetained);
    },
  );

  it.each([undefined, false, true])(
    'lets CSS retain any label with one line and one glyph of width regardless of history (%s)',
    (previous) => {
      expect(resolveFarLabelLayout(11.9, 100, previous).labelRetained).toBe(
        false,
      );
      for (const width of [12, 20.9, 21, 30, 35, 35.9])
        expect(resolveFarLabelLayout(width, 100, previous).labelRetained).toBe(
          true,
        );
      expect(resolveFarLabelLayout(50, 41, previous).labelRetained).toBe(true);
      expect(resolveFarLabelLayout(100, 15.9, previous).labelRetained).toBe(
        false,
      );
    },
  );
  it.each([0.1, 0.095])(
    'shrinks padding to retain 12px labels at zoom %s',
    (zoom) => {
      const width = (240 - 6) * zoom;
      const layout = resolveFarLabelLayout(width, (180 - 6) * zoom);
      expect(layout.labelRetained).toBe(true);
      expect(layout.availableWidth).toBeGreaterThanOrEqual(12);
      expect(layout.horizontalInset).toBeLessThanOrEqual(6);
      expect(layout.availableWidth + layout.horizontalInset * 2).toBeCloseTo(
        width,
      );
    },
  );
  it.each([
    [0.1, true],
    [0.095, true],
    [0.09, false],
    [0.085, false],
    [0.08, false],
  ])(
    'fits a 240x180 Note at zoom %s only when a complete 16px line fits',
    (zoom, retained) => {
      const layout = resolveFarLabelLayout((240 - 6) * zoom, (180 - 6) * zoom);
      expect(layout.labelRetained).toBe(retained);
      expect(layout.availableWidth).toBeGreaterThanOrEqual(12);
      expect(layout.lines).toBe(retained ? 1 : 0);
    },
  );
  it.each([
    [16, 0],
    [20, 2],
    [24, 4],
    [28, 6],
    [40, 6],
  ])(
    'reduces vertical insets at height %s to %s without changing horizontal insets',
    (height, inset) => {
      const layout = resolveFarLabelLayout(80, height);
      expect(layout.verticalInset).toBe(inset);
      expect(layout.availableWidth).toBe(68);
      expect(layout.labelRetained).toBe(true);
      expect(layout.availableHeight + inset * 2).toBe(height);
    },
  );
});

describe('pages stored in the Space', () => {
  const resolve = (
    width: number,
    height: number,
    previous: NodePresentationMode,
    zoom = 1,
  ) =>
    resolveNodePresentation(
      zoom,
      width,
      height,
      previous,
      true,
      'web',
      LOCAL_PAGE_READING_THRESHOLDS,
    );

  it('enter reading at 120px on the short side and leave below 100px', () => {
    expect(resolve(300, 119, 'overview')).toBe('overview');
    expect(resolve(119, 300, 'overview')).toBe('overview');
    expect(resolve(120, 120, 'overview')).toBe('reading');
    expect(resolve(100, 100, 'reading')).toBe('reading');
    expect(resolve(99, 300, 'reading')).toBe('overview');
    expect(resolve(300, 99, 'reading')).toBe('overview');
  });

  it('give way to the minimal presentation at far zoom by default', () => {
    const belowEnter = SEMANTIC_ZOOM_CONFIG.minimalZoom.enter - 0.0001;
    expect(resolve(1000, 800, 'reading', belowEnter)).toBe('minimal');
  });

  it('read at any zoom when screen size alone decides', () => {
    const atAnyZoom = (
      width: number,
      height: number,
      previous: NodePresentationMode,
      zoom: number,
    ) =>
      resolveNodePresentation(
        zoom,
        width,
        height,
        previous,
        true,
        'web',
        LOCAL_PAGE_READING_THRESHOLDS,
        true,
      );
    // A large node far out is still large on screen.
    expect(atAnyZoom(320, 373, 'overview', 0.2)).toBe('reading');
    expect(atAnyZoom(320, 373, 'minimal', 0.05)).toBe('reading');
    // Too small to read: zoom picks the stand-in as before.
    expect(atAnyZoom(110, 90, 'overview', 0.2)).toBe('minimal');
    expect(atAnyZoom(110, 90, 'overview', 0.5)).toBe('overview');
    expect(
      resolveNodePresentation(
        0.2,
        600,
        400,
        'overview',
        true,
        'web',
        undefined,
        true,
      ),
    ).toBe('reading');
    expect(
      resolveNodePresentation(
        0.2,
        500,
        400,
        'overview',
        true,
        'web',
        undefined,
        true,
      ),
    ).toBe('minimal');
    // Types without a reading view are unaffected.
    expect(
      resolveNodePresentation(
        0.15,
        2000,
        2000,
        'overview',
        false,
        'video',
        undefined,
        true,
      ),
    ).toBe('minimal');
  });

  it('leave PDFs on the 560 x 360 reading threshold', () => {
    expect(resolveNodePresentation(1, 500, 340, 'overview', true, 'pdf')).toBe(
      'overview',
    );
    expect(resolveNodePresentation(1, 560, 360, 'overview', true, 'pdf')).toBe(
      'reading',
    );
  });
});

describe('remote sites', () => {
  const resolve = (
    width: number,
    height: number,
    previous: NodePresentationMode,
  ) =>
    resolveNodePresentation(
      1,
      width,
      height,
      previous,
      true,
      'web',
      REMOTE_PAGE_READING_THRESHOLDS,
      true,
    );

  it('go live at 480 x 320 on screen and back to their card below 400 x 260', () => {
    expect(resolve(479, 400, 'overview')).toBe('overview');
    expect(resolve(600, 319, 'overview')).toBe('overview');
    expect(resolve(480, 320, 'overview')).toBe('reading');
    expect(resolve(400, 260, 'reading')).toBe('reading');
    expect(resolve(399, 300, 'reading')).toBe('overview');
    expect(resolve(450, 259, 'reading')).toBe('overview');
  });

  it('keep a link at the default node size a card at 100%', () => {
    expect(resolve(400, 400, 'overview')).toBe('overview');
    expect(REMOTE_PAGE_READING_THRESHOLDS.enterWidth).toBeGreaterThan(400);
  });
});
