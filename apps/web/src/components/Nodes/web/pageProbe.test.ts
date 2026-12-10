// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  WEB_PAGE_PROBE_REQUEST,
  WEB_PAGE_PROBE_RESULT,
  WEB_PAGE_SCROLLED,
} from '@huabu/shared/web-page-probe';

import {
  attachPageFrame,
  carriesPageProbe,
  isPageProbeReady,
  probePage,
  resetPageProbes,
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
