// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  WEB_PAGE_PROBE_REQUEST,
  WEB_PAGE_PROBE_RESULT,
  WEB_PAGE_PROBE_SCRIPT,
  WEB_PAGE_SCROLLED,
} from '@huabu/shared/web-page-probe';

import {
  attachPageFrame,
  carriesPageProbe,
  isPageProbeReady,
  probePage,
  reportPageScroll,
  resetPageProbes,
  usePageScroll,
  withPageProbe,
} from './pageProbe';

/** What a page's window is to the application: somewhere to post to. */
interface PageWindow {
  postMessage: ReturnType<typeof vi.fn>;
}

// The test DOM loads no frames, so each frame is given a window to speak for.
function frame(): HTMLIFrameElement {
  const element = document.createElement('iframe');
  Object.defineProperty(element, 'contentWindow', {
    value: { postMessage: vi.fn() } satisfies PageWindow,
  });
  document.body.append(element);
  return element;
}

const windowOf = (element: HTMLIFrameElement) =>
  element.contentWindow as unknown as PageWindow;

/** A message as the browser delivers it from a window. */
function say(source: unknown, data: unknown) {
  const event = new MessageEvent('message', { data });
  Object.defineProperty(event, 'source', { value: source });
  window.dispatchEvent(event);
}

/** What the application last asked a frame. */
function asked(target: HTMLIFrameElement): { id: string } {
  const calls = windowOf(target).postMessage.mock.calls;
  return calls[calls.length - 1]?.[0] as { id: string };
}

const answer = (id: string, extra: Record<string, unknown> = {}) => ({
  type: WEB_PAGE_PROBE_RESULT,
  id,
  text: 'A paragraph',
  contextBefore: 'Before',
  contextAfter: 'After',
  element: 'p#notes',
  html: '<!doctype html><html><body><p>A paragraph</p></body></html>',
  scrollX: 0,
  scrollY: 150,
  width: 640,
  height: 420,
  dark: false,
  ...extra,
});

afterEach(() => {
  resetPageProbes();
  document.body.replaceChildren();
});

describe('carriesPageProbe', () => {
  it('is true only for an address that asks for the probe', () => {
    expect(carriesPageProbe('/api/canvas/c/artifact/a.html?probe=1')).toBe(
      true,
    );
    expect(carriesPageProbe('/api/canvas/c/artifact/a.html')).toBe(false);
    expect(carriesPageProbe('data:text/html,<p>x</p>')).toBe(false);
    expect(carriesPageProbe(undefined)).toBe(false);
  });
});

describe('probePage', () => {
  it('is not ready until the page probe has spoken', () => {
    const page = frame();
    attachPageFrame('node', page);
    expect(isPageProbeReady('node')).toBe(false);
    say(page.contentWindow, {
      type: WEB_PAGE_SCROLLED,
      scrollX: 0,
      scrollY: 0,
    });
    expect(isPageProbeReady('node')).toBe(true);
  });

  it('asks nothing of a page that is not ready', async () => {
    attachPageFrame('node', frame());
    await expect(probePage('node')).resolves.toBeNull();
    await expect(probePage('other')).resolves.toBeNull();
  });

  it('returns the answer of the page it asked', async () => {
    const page = frame();
    attachPageFrame('node', page);
    say(page.contentWindow, {
      type: WEB_PAGE_SCROLLED,
      scrollX: 0,
      scrollY: 0,
    });
    const result = probePage('node', {
      left: 10,
      top: 20,
      right: 110,
      bottom: 60,
    });
    const request = asked(page);
    expect(request).toMatchObject({
      type: WEB_PAGE_PROBE_REQUEST,
      box: { left: 10, top: 20, right: 110, bottom: 60 },
    });
    say(page.contentWindow, answer(request.id));
    await expect(result).resolves.toMatchObject({
      text: 'A paragraph',
      element: 'p#notes',
      scrollY: 150,
      width: 640,
      height: 420,
    });
  });

  it('ignores an answer from any other window', async () => {
    const page = frame();
    const other = frame();
    attachPageFrame('node', page);
    attachPageFrame('other', other);
    for (const each of [page, other])
      say(each.contentWindow, {
        type: WEB_PAGE_SCROLLED,
        scrollX: 0,
        scrollY: 0,
      });
    const result = probePage('node');
    const { id } = asked(page);
    // Another page, and the application's own window, answer in its place.
    say(other.contentWindow, answer(id, { text: 'Forged' }));
    say(window, answer(id, { text: 'Forged' }));
    say(page.contentWindow, answer(id));
    await expect(result).resolves.toMatchObject({ text: 'A paragraph' });
  });

  it('refuses an answer without a usable viewport and bounds what it keeps', async () => {
    const page = frame();
    attachPageFrame('node', page);
    say(page.contentWindow, {
      type: WEB_PAGE_SCROLLED,
      scrollX: 0,
      scrollY: 0,
    });
    let result = probePage('node');
    say(page.contentWindow, answer(asked(page).id, { width: 0 }));
    await expect(result).resolves.toBeNull();

    result = probePage('node');
    say(
      page.contentWindow,
      answer(asked(page).id, {
        text: 'x'.repeat(9000),
        element: 42,
        scrollY: -5,
      }),
    );
    const kept = await result;
    expect(kept?.text).toHaveLength(4000);
    expect(kept?.element).toBe('');
    expect(kept?.scrollY).toBe(0);
  });

  it('gives up on a page whose frame goes away', async () => {
    const page = frame();
    const release = attachPageFrame('node', page);
    say(page.contentWindow, {
      type: WEB_PAGE_SCROLLED,
      scrollX: 0,
      scrollY: 0,
    });
    const result = probePage('node');
    release();
    await expect(result).resolves.toBeNull();
    expect(isPageProbeReady('node')).toBe(false);
  });
});

/** Where the hook says a node's page is scrolled to, as it changes. */
function renderHook(read: () => { x: number; y: number }) {
  const result = { current: { x: 0, y: 0 } };
  const root = createRoot(
    document.body.appendChild(document.createElement('div')),
  );
  function Harness() {
    result.current = read();
    return null;
  }
  act(() => root.render(createElement(Harness)));
  return { result };
}

describe('usePageScroll', () => {
  it('follows what a page reports about its own scrolling', () => {
    const page = frame();
    attachPageFrame('node', page);
    const { result } = renderHook(() => usePageScroll('node'));
    expect(result.current).toEqual({ x: 0, y: 0 });
    act(() =>
      say(page.contentWindow, {
        type: WEB_PAGE_SCROLLED,
        scrollX: 4,
        scrollY: 150,
      }),
    );
    expect(result.current).toEqual({ x: 4, y: 150 });
    // The application does not scroll this frame, so it has no say.
    act(() => reportPageScroll('node', { x: 0, y: 900 }));
    expect(result.current).toEqual({ x: 4, y: 150 });
  });

  it('follows the application for a frame the application scrolls', () => {
    const page = frame();
    const release = attachPageFrame('node', page, { hostScrolled: true });
    const { result } = renderHook(() => usePageScroll('node'));
    // The page's own report says it has started, and nothing about where
    // the frame is: a frame as tall as its document never scrolls itself.
    act(() =>
      say(page.contentWindow, {
        type: WEB_PAGE_SCROLLED,
        scrollX: 0,
        scrollY: 0,
      }),
    );
    expect(isPageProbeReady('node')).toBe(true);
    act(() => reportPageScroll('node', { x: 0, y: 260 }));
    expect(result.current).toEqual({ x: 0, y: 260 });
    act(() => release());
    expect(result.current).toEqual({ x: 0, y: 0 });
  });
});

describe('withPageProbe', () => {
  const probe = `<script data-huabu-page-probe>${WEB_PAGE_PROBE_SCRIPT}</script>`;

  it('appends the probe to a percent-encoded page without decoding it', () => {
    const page = encodeURIComponent('<p>Caf\u00e9 100%</p>');
    expect(withPageProbe(`data:text/html,${page}`)).toBe(
      `data:text/html,${page}${encodeURIComponent(probe)}`,
    );
  });

  it('keeps the bytes and the declared encoding of a base64 page', () => {
    // "<p>Caf\u00e9</p>" in windows-1252: the accented letter is one byte.
    const bytes = '<p>Caf\xe9</p>';
    const framed = withPageProbe(
      `data:text/html;charset=windows-1252;base64,${btoa(bytes)}`,
    );
    const prefix = 'data:text/html;charset=windows-1252;base64,';
    expect(framed?.startsWith(prefix)).toBe(true);
    expect(atob(framed?.slice(prefix.length) ?? '')).toBe(`${bytes}${probe}`);
  });

  it('reads the base64 marker with the white space a header may carry', () => {
    const page = '<h1>Hello</h1>';
    for (const header of ['text/html; base64', 'text/html;base64 ']) {
      const framed = withPageProbe(`data:${header},${btoa(page)}`);
      expect(atob(framed?.slice(`data:${header},`.length) ?? '')).toBe(
        `${page}${probe}`,
      );
    }
  });

  it('leaves a fragment after the payload', () => {
    const page = encodeURIComponent('<p id="target">Here</p>');
    expect(withPageProbe(`data:text/html,${page}#target`)).toBe(
      `data:text/html,${page}${encodeURIComponent(probe)}#target`,
    );
    const framed = withPageProbe(
      `data:text/html;base64,${btoa('<p id="target">Here</p>')}#target`,
    );
    expect(framed?.endsWith('#target')).toBe(true);
    expect(
      atob(
        framed?.slice('data:text/html;base64,'.length, -'#target'.length) ?? '',
      ),
    ).toBe(`<p id="target">Here</p>${probe}`);
  });

  it('is plain ASCII, so it reads the same in any encoding a page declares', () => {
    expect([...probe].every((char) => char.charCodeAt(0) < 128)).toBe(true);
  });

  it('leaves alone a page in an encoding where ASCII does not read as itself', () => {
    // "<p>" in UTF-16, little endian, after its byte order mark.
    const utf16 = '\xff\xfe<\x00p\x00>\x00';
    expect(withPageProbe(`data:text/html;base64,${btoa(utf16)}`)).toBeNull();
    const utf32BE = '\x00\x00\xfe\xff\x00\x00\x00<';
    expect(withPageProbe(`data:text/html;base64,${btoa(utf32BE)}`)).toBeNull();
    expect(withPageProbe('data:text/html,%FF%FE%3C%00p%00%3E%00')).toBeNull();
    expect(withPageProbe('data:text/html,%fe%ff%00%3C%00p%00%3E')).toBeNull();
    expect(
      withPageProbe(`data:text/html;charset=UTF-16LE;base64,${btoa('<\x00')}`),
    ).toBeNull();
    expect(withPageProbe('data:text/html;charset=utf-16,%3C%00')).toBeNull();
  });

  it('leaves alone what is not an HTML page or cannot be read', () => {
    expect(withPageProbe('data:image/png;base64,AAAA')).toBeNull();
    expect(withPageProbe('data:text/html')).toBeNull();
    expect(withPageProbe('data:text/html;base64,***')).toBeNull();
    expect(withPageProbe('https://example.test/page.html')).toBeNull();
  });
});
