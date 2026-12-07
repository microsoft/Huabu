// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetFrameColorScheme, useFramePrefersDark } from './frameColorScheme';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe('useFramePrefersDark', () => {
  let root: Root;
  let answer: boolean | null = null;
  function Probe() {
    answer = useFramePrefersDark();
    return null;
  }
  const probeFrame = () =>
    document.body.querySelector<HTMLIFrameElement>('iframe[sandbox]');
  /** The hidden frame reporting what it was told. */
  const report = (dark: unknown, source?: unknown) =>
    act(() => {
      window.dispatchEvent(
        Object.assign(new Event('message'), {
          source: source ?? probeFrame()?.contentWindow,
          data: { type: 'huabu-frame-color-scheme', dark },
        }),
      );
    });

  beforeEach(() => {
    vi.useFakeTimers();
    resetFrameColorScheme();
    document.documentElement.style.colorScheme = '';
    root = createRoot(document.createElement('div'));
    act(() => root.render(<Probe />));
  });
  afterEach(() => {
    act(() => root.unmount());
    probeFrame()?.remove();
    vi.useRealTimers();
  });

  it('is unknown until a frame has said what it is given', () => {
    expect(answer).toBeNull();
    const frame = probeFrame();
    // The frame is asked once it has loaded, never as it starts: only a
    // frame that has been laid out knows the scheme it is given.
    expect(frame?.srcdoc).toContain("addEventListener('message'");
    expect(frame?.srcdoc).not.toMatch(/<script>parent\.postMessage/);
    const asked = vi.fn();
    Object.defineProperty(frame, 'contentWindow', {
      configurable: true,
      value: { postMessage: asked },
    });
    act(() => {
      frame?.dispatchEvent(new Event('load'));
    });
    expect(asked).toHaveBeenCalledExactlyOnceWith(
      'huabu-frame-color-scheme',
      '*',
    );
    // Scripts only, hidden, and outside the tab order.
    expect(frame?.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame?.getAttribute('aria-hidden')).toBe('true');
    expect(frame?.style.visibility).toBe('hidden');
    report(false);
    expect(answer).toBe(false);
    // The frame was only there to answer.
    expect(probeFrame()).toBeNull();
  });

  it('takes the answer of the frame over what the application prefers', () => {
    // A dark system: the application prefers dark, yet declares a light
    // scheme, and the engine tells the pages it frames light.
    vi.stubGlobal('matchMedia', () => ({
      matches: true,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    try {
      report(false);
      expect(answer).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('ignores a message that is not from its own frame', () => {
    report(true, window);
    expect(answer).toBeNull();
    report('yes');
    expect(answer).toBeNull();
    report(true);
    expect(answer).toBe(true);
  });

  it('estimates from the declared scheme when no frame answers', () => {
    document.documentElement.style.colorScheme = 'dark';
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(answer).toBe(true);
    expect(probeFrame()).toBeNull();
  });

  it('asks again when the application changes the scheme it declares', async () => {
    report(false);
    expect(probeFrame()).toBeNull();
    await act(async () => {
      document.documentElement.classList.add('dark');
      await Promise.resolve();
    });
    expect(probeFrame()).not.toBeNull();
    report(true);
    expect(answer).toBe(true);
    document.documentElement.classList.remove('dark');
  });
});
