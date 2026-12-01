// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { beforeEach, describe, expect, it } from 'vitest';

import { MAX_LIVE_LOCAL_PAGES } from '@/config/semanticZoom';

import {
  isLocalWebSource,
  livePageStanding,
  resetLivePages,
} from './livePages';

import type { ReactFlowState } from '@xyflow/react';

interface PageFixture {
  id: string;
  x: number;
  y?: number;
  width?: number;
  height?: number;
  src?: string;
  type?: string;
  selected?: boolean;
  hidden?: boolean;
  missing?: boolean;
}

function stateOf(
  pages: PageFixture[],
  transform: [number, number, number] = [0, 0, 1],
): ReactFlowState {
  const nodes = pages.map((page) => ({
    id: page.id,
    type: page.type ?? 'web',
    selected: page.selected,
    hidden: page.hidden,
    data: {
      src: page.src ?? 'artifact-board.html',
      ...(page.missing ? { artifactMissing: true } : {}),
    },
    style: { width: page.width ?? 200, height: page.height ?? 200 },
    internals: { positionAbsolute: { x: page.x, y: page.y ?? 0 } },
  }));
  return {
    nodes,
    nodeLookup: new Map(nodes.map((node) => [node.id, node])),
    transform,
    width: 4000,
    height: 1000,
  } as unknown as ReactFlowState;
}

function row(count: number): PageFixture[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `page-${index}`,
    x: index * 250,
  }));
}

const isLivePageGranted = (state: ReactFlowState, id: string) =>
  livePageStanding(state, id).granted;

/** The pages that are live: readable, and within the budget. */
function live(state: ReactFlowState): string[] {
  return [...state.nodeLookup.keys()].filter((id) => {
    const standing = livePageStanding(state, id);
    return standing.readable && standing.granted;
  });
}

function granted(state: ReactFlowState): string[] {
  return [...state.nodeLookup.keys()].filter((id) =>
    isLivePageGranted(state, id),
  );
}

beforeEach(() => resetLivePages());

describe('isLocalWebSource', () => {
  it('tells pages stored in the Space from remote sites', () => {
    expect(isLocalWebSource('artifact-board.html')).toBe(true);
    expect(isLocalWebSource('data:text/html,<p>Hi</p>')).toBe(true);
    expect(isLocalWebSource('https://example.com/')).toBe(false);
    expect(isLocalWebSource('HTTP://example.com/')).toBe(false);
    expect(isLocalWebSource('')).toBe(false);
    expect(isLocalWebSource(undefined)).toBe(false);
  });
});

describe('livePageStanding', () => {
  it('grants every page while they fit the budget', () => {
    const state = stateOf(row(MAX_LIVE_LOCAL_PAGES));
    expect(granted(state)).toHaveLength(MAX_LIVE_LOCAL_PAGES);
  });

  it('keeps the pages nearest the viewport centre when over budget', () => {
    // 16 pages across a 4000px viewport: the two at each end are farthest.
    const state = stateOf(row(16));
    expect(granted(state)).toEqual(
      Array.from({ length: 12 }, (_, index) => `page-${index + 2}`),
    );
  });

  it('always keeps the selected page', () => {
    const pages = row(16);
    pages[0].selected = true;
    const result = granted(stateOf(pages));
    expect(result).toHaveLength(MAX_LIVE_LOCAL_PAGES);
    expect(result).toContain('page-0');
    expect(result).not.toContain('page-15');
    expect(result).not.toContain('page-1');
  });

  it('counts only pages that could be live in the viewport', () => {
    const pages: PageFixture[] = [
      ...row(MAX_LIVE_LOCAL_PAGES),
      { id: 'offscreen', x: 9000 },
      { id: 'hidden', x: 100, y: 300, hidden: true },
      { id: 'tiny', x: 100, y: 300, width: 80, height: 80 },
      // Below the size at which a page enters reading: it holds no place.
      { id: 'small', x: 1000, y: 300, width: 110, height: 110 },
      // A remote site is never counted: it has no live page to budget.
      { id: 'remote', x: 400, y: 300, src: 'https://example.com/' },
      { id: 'pdf', x: 700, y: 300, type: 'pdf' },
    ];
    const state = stateOf(pages);
    for (const page of row(MAX_LIVE_LOCAL_PAGES))
      expect(isLivePageGranted(state, page.id)).toBe(true);
  });

  it('follows the viewport as it moves', () => {
    const pages = row(16);
    const near = stateOf(pages);
    expect(isLivePageGranted(near, 'page-0')).toBe(false);
    // Shift the row right: thirteen pages stay in view, the first nearer
    // the centre than the last.
    const shifted = stateOf(pages, [750, 0, 1]);
    expect(isLivePageGranted(shifted, 'page-0')).toBe(true);
    expect(isLivePageGranted(shifted, 'page-12')).toBe(false);
  });

  it('holds at any zoom: a large page far out still counts', () => {
    const state = stateOf(
      row(16).map((page) => ({ ...page, width: 1000, height: 1000 })),
      [0, 0, 0.2],
    );
    expect(granted(state)).toHaveLength(MAX_LIVE_LOCAL_PAGES);
  });

  it('never budgets a remote site: it shows a reader view, not a page', () => {
    const sites: PageFixture[] = Array.from({ length: 30 }, (_, index) => ({
      id: `site-${index}`,
      x: index * 620,
      y: 300,
      width: 600,
      height: 400,
      src: `https://site-${index}.example/`,
    }));
    const pages = [...row(MAX_LIVE_LOCAL_PAGES), ...sites];
    // However many remote sites are on screen, all are granted, and they take
    // no place from the stored pages.
    expect(granted(stateOf(pages))).toHaveLength(pages.length);
    // Stored pages over their own budget lose theirs, remote sites do not.
    const crowded = stateOf([...row(16), ...sites]);
    expect(
      granted(crowded).filter((id) => id.startsWith('site-')),
    ).toHaveLength(30);
    expect(
      granted(crowded).filter((id) => id.startsWith('page-')),
    ).toHaveLength(MAX_LIVE_LOCAL_PAGES);
  });

  it('goes on counting pages through the band in which they stay live', () => {
    const pages = row(16);
    expect(granted(stateOf(pages))).toHaveLength(MAX_LIVE_LOCAL_PAGES);
    // 200px at 55% is 110px: under the size to enter reading, over the size
    // to leave it. The pages are still live, so the budget still holds.
    expect(granted(stateOf(pages, [0, 0, 0.55]))).toHaveLength(
      MAX_LIVE_LOCAL_PAGES,
    );
    // Below the size to leave reading they stop counting.
    expect(granted(stateOf(pages, [0, 0, 0.4]))).toHaveLength(16);
  });

  it('does not count a page in that band that never became live', () => {
    // Sixteen pages first seen at 110px have not entered reading.
    expect(granted(stateOf(row(16), [0, 0, 0.55]))).toHaveLength(16);
  });

  it("keeps a page's standing in that band while it is out of view", () => {
    const pages = row(16);
    expect(granted(stateOf(pages))).toHaveLength(MAX_LIVE_LOCAL_PAGES);
    // Panned far away at a size inside the band, then back.
    granted(stateOf(pages, [-90_000, 0, 0.55]));
    expect(granted(stateOf(pages, [0, 0, 0.55]))).toHaveLength(
      MAX_LIVE_LOCAL_PAGES,
    );
  });

  it('gives no place to a node whose file is missing', () => {
    const pages = row(16).map((page, index) => ({
      ...page,
      // The four nearest the centre have lost their files.
      missing: index >= 6 && index < 10,
    }));
    const state = stateOf(pages);
    const live = granted(state).filter(
      (id) => !['page-6', 'page-7', 'page-8', 'page-9'].includes(id),
    );
    // The other twelve all fit: none is displaced by a notice.
    expect(live).toHaveLength(12);
  });

  it('forgets pages that have all left reading', () => {
    // Twelve small pages at the centre and one larger page farther out.
    const pages: PageFixture[] = [
      ...Array.from({ length: 12 }, (_, index) => ({
        id: `page-${index}`,
        x: 1000 + (index % 6) * 250,
        y: 250 + Math.floor(index / 6) * 250,
      })),
      { id: 'large', x: 3400, y: 100, width: 250, height: 250 },
    ];
    // Thirteen are large enough at 100%: the farthest goes without.
    expect(isLivePageGranted(stateOf(pages), 'large')).toBe(false);
    // At 39% nothing is large enough to read.
    granted(stateOf(pages, [0, 0, 0.39]));
    // At 55% only the larger page is (137px); the others (110px) left
    // reading and have not entered it again, so they hold no place.
    const state = stateOf(pages, [0, 0, 0.55]);
    expect(isLivePageGranted(state, 'large')).toBe(true);
  });

  it('says a page is readable by its size, with hysteresis', () => {
    const page: PageFixture[] = [{ id: 'page', x: 100 }];
    const readable = (zoom: number) =>
      livePageStanding(stateOf(page, [0, 0, zoom]), 'page').readable;
    // 200px: enters at 120px (60%), leaves below 100px (50%).
    expect(readable(0.55)).toBe(false);
    expect(readable(0.6)).toBe(true);
    expect(readable(0.5)).toBe(true);
    expect(readable(0.49)).toBe(false);
    expect(readable(0.55)).toBe(false);
  });

  it('counts exactly the pages it calls readable', () => {
    // Sixteen pages, and a smaller one off to the side that was large enough
    // at 100% but whose node was never in view, so never mounted.
    const pages: PageFixture[] = [
      ...row(16),
      { id: 'aside', x: 9000, width: 140, height: 140 },
    ];
    livePageStanding(stateOf(pages), 'aside');
    // Zoomed out with everything in view: the small page (126px) is still
    // readable by its history, so it is live if it holds a place, and holds
    // a place only if it is live. Twelve are live, never eleven.
    const zoomedOut = stateOf(
      pages.map((page) => (page.id === 'aside' ? { ...page, x: 2000 } : page)),
      [0, 0, 0.9],
    );
    expect(livePageStanding(zoomedOut, 'aside').readable).toBe(true);
    expect(live(zoomedOut)).toHaveLength(MAX_LIVE_LOCAL_PAGES);
  });
});
