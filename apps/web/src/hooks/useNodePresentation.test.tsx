// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetLivePages } from '@/components/Nodes/web/livePages';

import { useNodePresentation } from './useNodePresentation';

import type * as LivePages from '@/components/Nodes/web/livePages';

const fixture = vi.hoisted(() => ({
  // Whether the shared page budget lets this node stay live.
  granted: true,
  // How often the shared page budget was asked.
  budgetAsked: 0,
  viewport: { x: 0, y: 0, zoom: 1 },
  node: {
    type: 'web',
    selected: false,
    hidden: false,
    style: { width: 600, height: 400 },
    measured: { width: 400, height: 200 },
    internals: { positionAbsolute: { x: 100, y: 100 } },
  },
  selectedCount: 0,
}));
vi.mock('@/components/Nodes/web/livePages', async (original) => {
  const actual = await original<typeof LivePages>();
  return {
    ...actual,
    // The real record of which pages are readable; the budget is the test's.
    livePageStanding: (...args: Parameters<typeof actual.livePageStanding>) => {
      fixture.budgetAsked += 1;
      return {
        ...actual.livePageStanding(...args),
        granted: fixture.granted,
      };
    },
  };
});
vi.mock('@xyflow/react', () => ({
  useViewport: () => fixture.viewport,
  useStore: (selector: (state: unknown) => unknown) =>
    selector({
      nodeLookup: new Map([['node', fixture.node]]),
      width: 1000,
      height: 800,
      transform: [
        fixture.viewport.x,
        fixture.viewport.y,
        fixture.viewport.zoom,
      ],
      nodes: Array.from({ length: fixture.selectedCount }, () => ({
        selected: true,
      })),
    }),
}));
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

describe('useNodePresentation', () => {
  let root: Root;
  let element: HTMLDivElement;
  let result: ReturnType<typeof useNodePresentation>;
  function Probe({ type }: { type: string }) {
    result = useNodePresentation('node', type);
    return null;
  }
  function render(type = 'pdf') {
    act(() => root.render(<Probe type={type} />));
  }
  beforeEach(() => {
    fixture.viewport = { x: 0, y: 0, zoom: 1 };
    fixture.granted = true;
    fixture.budgetAsked = 0;
    resetLivePages();
    fixture.node.style = { width: 600, height: 400 };
    fixture.node.internals.positionAbsolute = { x: 100, y: 100 };
    fixture.node.selected = false;
    fixture.node.hidden = false;
    fixture.selectedCount = 0;
    element = document.createElement('div');
    root = createRoot(element);
  });
  afterEach(() => act(() => root.unmount()));

  it('uses live geometry and screen zoom, not stale measured dimensions', () => {
    render();
    expect(result.mode).toBe('reading');
    fixture.viewport.zoom = 0.5;
    render();
    expect(result.mode).toBe('overview');
    fixture.viewport.zoom = 0.19;
    render();
    expect(result.mode).toBe('minimal');
  });
  it('keeps a page stored in the Space live down to a legible size', () => {
    const node = fixture.node as typeof fixture.node & {
      data?: { src: string };
    };
    node.data = { src: 'artifact-board.html' };
    try {
      fixture.viewport.zoom = 0.5;
      render('web');
      expect(result.mode).toBe('reading');
      // 600 x 400 at 26% is 156 x 104: inside the band, so reading is kept.
      fixture.viewport.zoom = 0.26;
      render('web');
      expect(result.mode).toBe('reading');
      fixture.node.style = { width: 600, height: 300 };
      render('web');
      expect(result.mode).toBe('overview');
      // Entering again needs 120px on the short side.
      fixture.node.style = { width: 600, height: 440 };
      render('web');
      expect(result.mode).toBe('overview');
      fixture.node.style = { width: 600, height: 480 };
      render('web');
      expect(result.mode).toBe('reading');
      // 600 x 480 at 19% is 114 x 91: below the band, so zoom decides.
      fixture.viewport.zoom = 0.19;
      render('web');
      expect(result.mode).toBe('minimal');
      // A large node at the same zoom is still large on screen.
      fixture.node.style = { width: 1600, height: 1800 };
      render('web');
      expect(result.mode).toBe('reading');

      node.data = { src: 'https://example.com/' };
      // 1600 x 1800 at 19% is 304 x 342: too small for a remote site.
      render('web');
      expect(result.mode).toBe('minimal');
      fixture.node.style = { width: 3200, height: 2400 };
      render('web');
      expect(result.mode).toBe('reading');

      // Remote sites go live at 480 x 320 on screen and hold to 400 x 260.
      fixture.node.style = { width: 600, height: 400 };
      fixture.viewport.zoom = 0.5;
      render('web');
      expect(result.mode).toBe('overview');
      fixture.viewport.zoom = 0.79;
      render('web');
      expect(result.mode).toBe('overview');
      fixture.viewport.zoom = 0.8;
      render('web');
      expect(result.mode).toBe('reading');
      fixture.viewport.zoom = 0.67;
      render('web');
      expect(result.mode).toBe('reading');
      fixture.viewport.zoom = 0.6;
      render('web');
      expect(result.mode).toBe('overview');
      // The same node as a PDF still needs 560 x 360.
      fixture.viewport.zoom = 0.9;
      render('pdf');
      expect(result.mode).toBe('overview');
      fixture.viewport.zoom = 0.5;
      fixture.node.style = { width: 600, height: 400 };
      render('web');
      expect(result.mode).toBe('overview');
    } finally {
      delete node.data;
    }
  });
  it('shows a stored page over the budget as it would be were it too small to read', () => {
    const node = fixture.node as typeof fixture.node & {
      data?: { src: string };
    };
    node.data = { src: 'artifact-board.html' };
    try {
      fixture.node.style = { width: 3200, height: 2400 };
      fixture.granted = false;
      // Large enough to read, but denied a place: its still image shows,
      // which is the overview presentation at this zoom.
      fixture.viewport.zoom = 0.5;
      render('web');
      expect(result.mode).toBe('overview');
      // Below the minimal band the stand-in is the far title, not the card.
      fixture.viewport.zoom = 0.19;
      render('web');
      expect(result.mode).toBe('minimal');
      // The stand-in keeps the band's hysteresis.
      fixture.viewport.zoom = 0.26;
      render('web');
      expect(result.mode).toBe('minimal');
      fixture.viewport.zoom = 0.28;
      render('web');
      expect(result.mode).toBe('overview');
      // Granted a place again, it reads at once.
      fixture.granted = true;
      fixture.viewport.zoom = 0.19;
      render('web');
      expect(result.mode).toBe('reading');
    } finally {
      delete node.data;
    }
  });
  it('names what stands in for a reading node at a zoom where a card is too small', () => {
    const node = fixture.node as typeof fixture.node & {
      data?: { src: string };
    };
    node.data = { src: 'https://example.com/' };
    try {
      // 2000 x 1600 at 24.9% is 498 x 398 on screen: large enough to read.
      fixture.node.style = { width: 2000, height: 1600 };
      fixture.viewport.zoom = 0.249;
      render('web');
      expect(result.mode).toBe('reading');
      // But were it showing a card, that card would be the far title.
      expect(result.standIn).toBe('minimal');
      // The stand-in keeps the band's hysteresis.
      fixture.viewport.zoom = 0.27;
      render('web');
      expect(result.standIn).toBe('minimal');
      fixture.viewport.zoom = 0.28;
      render('web');
      expect(result.standIn).toBe('overview');
      expect(result.mode).toBe('reading');
    } finally {
      delete node.data;
    }
  });

  it('lets the shared page budget see a Web node leave reading as well as enter it', () => {
    const node = fixture.node as typeof fixture.node & {
      data?: { src: string };
    };
    node.data = { src: 'artifact-board.html' };
    try {
      fixture.viewport.zoom = 0.5;
      render('web');
      expect(result.mode).toBe('reading');
      const whileReading = fixture.budgetAsked;
      expect(whileReading).toBeGreaterThan(0);
      // Too small to read, and then out of view: the budget is still asked,
      // so its record of which pages are large enough stays current.
      fixture.viewport.zoom = 0.1;
      render('web');
      expect(result.mode).toBe('minimal');
      expect(fixture.budgetAsked).toBeGreaterThan(whileReading);
      const whileSmall = fixture.budgetAsked;
      fixture.node.internals.positionAbsolute.x = 90_000;
      render('web');
      expect(fixture.budgetAsked).toBeGreaterThan(whileSmall);
      // Other node types never ask.
      const before = fixture.budgetAsked;
      render('pdf');
      expect(fixture.budgetAsked).toBe(before);
    } finally {
      delete node.data;
    }
  });

  it('gates visibility by absolute nested-node position, viewport and hidden state', () => {
    render();
    expect(result.isVisible).toBe(true);
    fixture.node.internals.positionAbsolute.x = 1200;
    render();
    expect(result.isVisible).toBe(false);
    fixture.viewport.x = -1000;
    render();
    expect(result.isVisible).toBe(true);
    fixture.node.hidden = true;
    render();
    expect(result.isVisible).toBe(false);
  });
  it('changes interaction ownership without changing the content layer', () => {
    render();
    expect(result.isSoleSelected).toBe(false);
    fixture.node.selected = true;
    fixture.selectedCount = 1;
    render();
    expect(result.isSoleSelected).toBe(true);
    expect(result.mode).toBe('reading');
    fixture.selectedCount = 2;
    render();
    expect(result.isSoleSelected).toBe(false);
    expect(result.mode).toBe('reading');
  });
  it('does not opt other node types into layered rendering', () => {
    fixture.viewport.zoom = 0.1;
    render('frame');
    expect(result.mode).toBe('overview');
  });
  it('keeps videos in ordinary mode at any size, with separate playback hysteresis', () => {
    fixture.node.style = { width: 2400, height: 1600 };
    render('video');
    expect(result.mode).toBe('overview');
    for (const [zoom, mode] of [
      [0.2, 'overview'],
      [0.199, 'minimal'],
      [0.239, 'minimal'],
      [0.24, 'overview'],
    ] as const) {
      fixture.viewport.zoom = zoom;
      render('video');
      expect(result.mode).toBe(mode);
    }
  });
  it('uses the shared zoom band even for short Notes', () => {
    fixture.node.style = { width: 400, height: 80 };
    for (const [zoom, expected] of [
      [0.5, 'overview'],
      [0.25, 'overview'],
      [0.249, 'minimal'],
      [0.25, 'minimal'],
      [0.279, 'minimal'],
      [0.28, 'overview'],
      [0.26, 'overview'],
    ] as const) {
      fixture.viewport.zoom = zoom;
      render('note');
      expect(result.mode).toBe(expected);
    }
    render('pdf');
    expect(result.mode).toBe('overview');
  });

  it.each(['note', 'pdf', 'web', 'office'])(
    'uses the shared 25/28 percent band for %s',
    (type) => {
      for (const [zoom, expected] of [
        [0.28, 'overview'],
        [0.25, 'overview'],
        [0.249, 'minimal'],
        [0.25, 'minimal'],
        [0.279, 'minimal'],
        [0.28, 'overview'],
      ] as const) {
        fixture.viewport.zoom = zoom;
        render(type);
        expect(result.mode).toBe(expected);
      }
    },
  );
});
