// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import type { Locator, Page } from '@playwright/test';

export async function sampleReadingLine(
  page: Page,
  viewport: Locator,
  probe: 'prepend' | 'balance' | 'prose',
  moving: boolean,
  change: boolean,
  release: () => void,
) {
  const signal = change ? 'releaseTrial' : 'releaseControl';
  await page.exposeFunction(signal, () => {
    if (change) release();
  });
  const cdp = await page.context().newCDPSession(page);
  const images: string[] = [];
  const acknowledgements: Promise<unknown>[] = [];
  let stopped = false;
  cdp.on('Page.screencastFrame', ({ data, sessionId }) => {
    if (stopped) return;
    images.push(data);
    acknowledgements.push(cdp.send('Page.screencastFrameAck', { sessionId }));
  });
  await page.addStyleTag({
    content: `::highlight(probe) { background-color:rgb(255 0 255); }`,
  });
  await cdp.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 });
  const trace = await viewport.evaluate(
    async (el, { probe, moving, change, signal }) => {
      const frame = () =>
        new Promise<number>((resolve) => requestAnimationFrame(resolve));
      const code = probe === 'balance';
      const prose = probe === 'prose';
      const row = () =>
        el.querySelector(
          `[data-chat-message-id="turn-3:${code || prose ? 1 : 0}"]`,
        );
      const lines = () => {
        const item = row();
        if (!item) throw Error('Missing synthetic code row');
        return item.querySelectorAll<HTMLElement>(
          prose ? '[data-cv-block] p' : 'code [data-cv-line]',
        );
      };
      const style = document.createElement('style');
      if (prose) {
        document.head.append(style);
        style.textContent =
          '[data-chat-message-id="turn-3:1"] [data-cv-block] p:nth-of-type(39){padding-bottom:48px!important}';
      }
      if (code) lines()[38].style.paddingBottom = '48px';
      for (let i = 0; i < 15; i++) await frame();
      const paragraph = prose
        ? [...lines()].find(
            (p) =>
              p.getBoundingClientRect().top >
              el.getBoundingClientRect().top + 90,
          )
        : undefined;
      if (prose && !paragraph) throw Error('Missing visible prose marker');
      const text =
        paragraph?.textContent ??
        (code ? 'source row 20' : 'Question 3 line 10');
      // Encode the input step in a gutter pixel, independent of the scroller.
      const clock = document.createElement('div');
      clock.style.cssText =
        'position:fixed;left:0;width:5px;height:2px;background:rgb(0 255 0);z-index:99999';
      document.body.append(clock);
      const frames: {
        dt: number;
        y: number;
        hidden: boolean;
        top: number;
        height: number;
      }[] = [];
      const writes: {
        frame: number;
        from: number;
        to: number;
        via?: string;
      }[] = [];
      const nativeBy = el.scrollBy.bind(el);
      const track =
        (native: typeof el.scrollBy, via: string) =>
        (options?: ScrollToOptions | number, y?: number) => {
          const from = el.scrollTop;
          if (typeof options === 'number') native(options, y ?? 0);
          else native(options);
          writes.push({
            frame: frames.length,
            from,
            to: el.scrollTop,
            via,
          });
        };
      el.scrollBy = track(nativeBy, 'by');
      el.scrollTo = track(el.scrollTo.bind(el), 'to');
      const top = Object.getOwnPropertyDescriptor(
        Element.prototype,
        'scrollTop',
      );
      const setTop = top?.set;
      const panel = el.parentElement;
      if (!setTop || !panel) throw Error('Expected a mounted scroll container');
      Object.defineProperty(el, 'scrollTop', {
        ...top,
        set(value: number) {
          writes.push({ frame: frames.length, from: el.scrollTop, to: value });
          setTop.call(el, value);
        },
      });
      let previous = await frame();
      try {
        for (let i = 0; i < 56; i++) {
          const now = await frame();
          const item = row();
          const node = prose
            ? paragraph?.firstChild
            : code
              ? item?.querySelectorAll('code [data-cv-line]')[20]?.firstChild
              : item?.querySelector('[data-chat-prompt-content]')?.firstChild;
          const offset = node?.textContent?.indexOf(text) ?? -1;
          const range = document.createRange();
          if (node && offset >= 0) {
            range.setStart(node, offset);
            range.setEnd(node, offset + 1);
            CSS.highlights.set('probe', new Highlight(range));
          }
          const rect = range.getBoundingClientRect();
          const bounds = el.getBoundingClientRect();
          const x = rect.left + rect.width / 2,
            y = rect.top + rect.height / 2;
          const hidden =
            !rect.height ||
            !node?.parentElement?.contains(document.elementFromPoint(x, y)) ||
            [
              ...panel.querySelectorAll(
                '[role=status],[data-chat-loading-indicator]',
              ),
            ].some((e) => {
              const b = e.getBoundingClientRect();
              return b.left <= x && b.right >= x && b.top <= y && b.bottom >= y;
            });
          frames.push({
            dt: now - previous,
            y: rect.top - bounds.top,
            hidden,
            top: el.scrollTop,
            height: item?.getBoundingClientRect().height ?? 0,
          });
          previous = now;
          clock.style.top = `${i + 1}px`;
          if (moving && i < 30) {
            el.dispatchEvent(
              new WheelEvent('wheel', { bubbles: true, deltaY: -2 }),
            );
            nativeBy(0, -2);
          }
          if (i === 5 && change) {
            if (prose) {
              style.textContent = style.textContent.replace('(39)', '(3)');
              if (
                !paragraph ||
                Math.abs(paragraph.getBoundingClientRect().top - rect.top) < 30
              )
                throw Error('Missing prose shift');
            } else if (code) {
              lines()[38].style.paddingBottom = '';
              lines()[2].style.paddingBottom = '48px';
            } else void Reflect.get(window, signal)();
          }
        }
        await frame();
        return { frames, writes };
      } finally {
        Reflect.deleteProperty(el, 'scrollTop');
        Reflect.deleteProperty(el, 'scrollBy');
        Reflect.deleteProperty(el, 'scrollTo');
        clock.remove();
        CSS.highlights.delete('probe');
      }
    },
    { probe, moving, change, signal },
  );
  stopped = true;
  await cdp.send('Page.stopScreencast');
  await Promise.all(acknowledgements);
  await cdp.detach();
  const painted = await page.evaluate(async (images) => {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw Error('Canvas required to decode painted markers');
    const samples: { step: number; y: number | null }[] = [];
    for (const data of images) {
      const image = await createImageBitmap(
        new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], {
          type: 'image/png',
        }),
      );
      canvas.width = image.width;
      canvas.height = image.height;
      ctx.drawImage(image, 0, 0);
      image.close();
      const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let step = -1;
      let y: number | null = null;
      for (let i = 0; i < pixels.length; i += 4) {
        if (
          step < 0 &&
          (i / 4) % canvas.width === 1 &&
          pixels[i] === 0 &&
          pixels[i + 1] === 255 &&
          pixels[i + 2] === 0
        )
          step = Math.floor(i / 4 / canvas.width) - 1;
        if (pixels[i] === 255 && pixels[i + 1] === 0 && pixels[i + 2] === 255) {
          y = Math.floor(i / 4 / canvas.width);
          break;
        }
      }
      if (step >= 0) samples.push({ step, y });
    }
    return samples;
  }, images);
  return { ...trace, painted };
}
