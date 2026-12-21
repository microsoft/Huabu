// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { expect, test, type Page } from '@playwright/test';

import type * as MessageModule from '../src/components/Messages/AIMessage';
import type * as ListModule from '../src/components/Messages/MessageList';
import type * as SessionModule from '../src/hooks/useChatSession';
import type * as ToolModule from '../src/store/toolStore';
import type * as ReactModule from 'react';
import type * as ReactDOMModule from 'react-dom/client';

declare global {
  interface Window {
    latexFixture: { render(content: string, streaming: boolean): void };
  }
}

const prose = String.raw`\keypoint{Automated trace-driven optimization uses traces to propose
changes but relies on task-level evaluation to establish their value.}
However, execution traces alone do not establish whether a proposed
change improves efficiency without compromising task performance.`;

async function mount(
  page: Page,
  theme: string,
  input: 'mouse' | 'finger',
  surface: 'card' | 'list' = 'card',
) {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.addInitScript(() => performance.setResourceTimingBufferSize(2000));
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    (route) =>
      route.fulfill({
        status: 503,
        body: 'Isolated renderer fixture: no backend',
      }),
  );
  // The sign-in gate mounts nothing until the Server says who is calling, so
  // the backend-less fixture answers that one request as a local deployment.
  await page.route('**/api/identity', (route) =>
    route.fulfill({
      json: {
        provider: 'local',
        principal: {
          principalId: 'local-owner',
          kind: 'user',
          displayName: 'Local owner',
        },
        member: true,
        owner: true,
      },
    }),
  );
  await page.goto('/playground/chat-performance?messages=2');
  await expect(page.locator('textarea[name="agent-message"]')).toBeVisible({
    timeout: 30_000,
  });
  await page.evaluate(
    async ({ theme, input, surface }) => {
      const loaded = (suffix: string) => {
        const resource = performance
          .getEntriesByType('resource')
          .find((entry) => new URL(entry.name).pathname.endsWith(suffix));
        if (!resource) throw new Error(`Missing loaded module: ${suffix}`);
        return resource.name;
      };
      const [
        { default: React },
        { default: ReactDOM },
        { AIMessage },
        { MessageList },
        { ChatSessionProvider },
        { useToolStore },
      ] = await Promise.all([
        import(loaded('/deps/react.js')) as Promise<{
          default: typeof ReactModule;
        }>,
        import(loaded('/deps/react-dom_client.js')) as Promise<{
          default: typeof ReactDOMModule;
        }>,
        import(loaded('/Messages/AIMessage/index.tsx')) as Promise<
          typeof MessageModule
        >,
        import(loaded('/Messages/MessageList.tsx')) as Promise<
          typeof ListModule
        >,
        import(loaded('/useChatSession.ts')) as Promise<typeof SessionModule>,
        import(loaded('/store/toolStore.ts')) as Promise<typeof ToolModule>,
      ]);
      const original = document.querySelector<HTMLElement>(
        '[data-chat-performance-fixture]',
      );
      if (!original) throw new Error('Missing original fixture');
      original.style.display = 'none';
      document.documentElement.classList.toggle('dark', theme === 'dark');
      useToolStore.setState({ inputModePreference: input });
      const host = document.createElement('main');
      host.id = 'latex-fixture';
      host.className = 'bg-surface text-fg-default';
      Object.assign(host.style, {
        position: 'fixed',
        top: '16px',
        left: '16px',
        width: '640px',
        maxWidth: 'calc(100vw - 32px)',
        maxHeight: 'calc(100vh - 32px)',
        overflowY: 'auto',
      });
      if (surface === 'list') {
        Object.assign(host.style, {
          height: '480px',
          display: 'flex',
          flexDirection: 'column',
          overflowY: 'hidden',
        });
      }
      document.body.append(host);
      const root = ReactDOM.createRoot(host);
      window.latexFixture = {
        render(content, streaming) {
          root.render(
            React.createElement(
              ChatSessionProvider,
              {
                value: {
                  threadId: 'latex-test',
                  canvasId: 'latex-canvas',
                  ownerCanvasId: 'latex-canvas',
                  conversationView: null,
                },
              },
              surface === 'card'
                ? React.createElement(AIMessage, {
                    messageId: 'latex-answer',
                    segments: [{ kind: 'text', text: content }],
                    isStreaming: streaming,
                  })
                : React.createElement(MessageList, {
                    threadId: 'latex-test',
                    viewKey: 'latex-test',
                    messages: content
                      ? [
                          {
                            id: 'latex-user',
                            role: 'user',
                            content: 'Stream the requested content.',
                          },
                          {
                            id: 'latex-answer',
                            role: 'assistant',
                            segments: [{ kind: 'text', text: content }],
                          },
                        ]
                      : [],
                    isLoading: streaming,
                    isActive: true,
                    isHistoryReady: true,
                  }),
            ),
          );
        },
      };
      window.latexFixture.render(
        surface === 'list' ? '' : 'Before source.',
        surface === 'card',
      );
    },
    { theme, input, surface },
  );
  if (surface === 'list')
    await expect(
      page.locator('#latex-fixture [data-chat-thread-root]'),
    ).toBeVisible();
}

for (const theme of ['light', 'dark']) {
  for (const input of ['mouse', 'finger'] as const) {
    test.describe(`${theme} ${input}`, () => {
      test.use({ hasTouch: input === 'finger' });
      test('source fences stay source across streaming and completion', async ({
        page,
      }, info) => {
        await mount(page, theme, input);
        const host = page.locator('#latex-fixture');
        for (const body of ['', '\\frac{a}{', '\\frac{a}{b}', prose]) {
          await page.evaluate(
            (content) => window.latexFixture.render(content, true),
            `Before source.\n\n\`\`\`latex\n${body}`,
          );
          const block = host.locator('.milkdown-code-block').first();
          await expect(block.locator('.cm-content')).toBeVisible();
          await expect(block.locator('.cm-line')).toHaveText(body.split('\n'));
          await expect(host.locator('.ProseMirror')).toHaveAttribute(
            'contenteditable',
            input === 'finger' ? 'false' : 'true',
          );
          await expect(block.locator('.preview-panel')).toHaveCount(0);
          await expect(host.locator('.katex')).toHaveCount(0);
        }
        const completed = `Before source.\n\n\`\`\`latex\n${prose}\n\`\`\`\n\nAfter source.\n\nInline $x$.\n\n$$\n\\frac{a}{b}\n$$\n\nEnd.`;
        await page.evaluate(
          (content) => window.latexFixture.render(content, false),
          completed,
        );
        const block = host.locator('.milkdown-code-block').first();
        await expect(block.locator('.preview-panel')).toHaveCount(0);
        await expect(block.locator('.cm-line')).toHaveText(prose.split('\n'));
        await expect(host.locator('.katex')).toHaveCount(2);
        await expect(
          host.getByText('After source.', { exact: true }),
        ).toBeVisible();
        await block.hover();
        await block.locator('.copy-button').click();
        await expect
          .poll(() => page.evaluate(() => navigator.clipboard.readText()))
          .toBe(prose);
        await host
          .getByRole('button', { name: 'Copy message', exact: true })
          .click();
        await expect
          .poll(() => page.evaluate(() => navigator.clipboard.readText()))
          .toBe(completed);
        const sourceBounds = await block.boundingBox();
        const afterBounds = await host
          .getByText('After source.', { exact: true })
          .boundingBox();
        if (!sourceBounds || !afterBounds)
          throw new Error('Missing source/paragraph bounds');
        expect(afterBounds.y).toBeGreaterThanOrEqual(
          sourceBounds.y + sourceBounds.height,
        );
        await page.setViewportSize({ width: 390, height: 844 });
        await expect
          .poll(() =>
            host.evaluate(
              (element) => element.scrollWidth - element.clientWidth,
            ),
          )
          .toBeLessThanOrEqual(1);
        await host.screenshot({
          path: info.outputPath(`${theme}-${input}.png`),
        });
      });

      test('code source soft-wraps on container resize without changing copied text', async ({
        page,
      }, info) => {
        await mount(page, theme, input);
        const host = page.locator('#latex-fixture');
        const body = `  ${'unbroken_token'.repeat(28)}\n\tindented source`;
        for (const language of ['text', 'latex', 'tex']) {
          const markdown = `\`\`\`${language}\n${body}\n\`\`\``;
          await page.evaluate(
            (content) => window.latexFixture.render(content, true),
            markdown,
          );
          const block = host.locator('.milkdown-code-block').first();
          await expect(block.locator('.cm-line')).toHaveText(body.split('\n'));
          const heights: number[] = [];
          for (const width of [640, 320, 520]) {
            await host.evaluate((element, width) => {
              element.style.width = `${width}px`;
            }, width);
            await expect
              .poll(() =>
                block
                  .locator('.cm-scroller')
                  .evaluate(
                    (element) => element.scrollWidth - element.clientWidth,
                  ),
              )
              .toBeLessThanOrEqual(1);
            const line = block.locator('.cm-line').first();
            await expect
              .poll(() =>
                line.evaluate(
                  (element) =>
                    element.getBoundingClientRect().height /
                    Number.parseFloat(getComputedStyle(element).lineHeight),
                ),
              )
              .toBeGreaterThan(1.5);
            heights.push(
              await line.evaluate(
                (element) => element.getBoundingClientRect().height,
              ),
            );
            await expect(block.locator('.cm-content')).toHaveClass(
              /cm-lineWrapping/,
            );
            await expect(block.locator('.cm-line')).toHaveText(
              body.split('\n'),
            );
          }
          expect(heights[1]).toBeGreaterThan(heights[0]);
          expect(heights[2]).toBeLessThan(heights[1]);
          await page.evaluate(
            (content) => window.latexFixture.render(content, false),
            markdown,
          );
          await block.hover();
          await block.locator('.copy-button').click();
          await expect
            .poll(() => page.evaluate(() => navigator.clipboard.readText()))
            .toBe(body);
          await host
            .getByRole('button', { name: 'Copy message', exact: true })
            .click();
          await expect
            .poll(() => page.evaluate(() => navigator.clipboard.readText()))
            .toBe(markdown);
        }
        await host.screenshot({
          path: info.outputPath(`wrapped-${theme}-${input}.png`),
        });
      });
    });
  }
}

for (const input of ['mouse', 'finger'] as const) {
  test.describe(`streaming ${input}`, () => {
    test.use({ hasTouch: input === 'finger' });
    test('preserves code views and follows output without fighting the reader', async ({
      page,
    }) => {
      await mount(page, 'light', input, 'list');
      const source = (count: number) =>
        `Before source.\n\n\`\`\`text\n${Array.from(
          { length: count },
          (_, i) => `const line_${i} = "streamed payload ${i}";`,
        ).join('\n')}`;
      await page.evaluate(
        (content) => window.latexFixture.render(content, true),
        source(3),
      );
      const host = page.locator('#latex-fixture');
      const scroller = host.locator('[data-chat-thread-root]');
      await expect(host.locator('.cm-content')).toBeVisible();
      const observation = await host.evaluate(
        async (host, chunks) => {
          const code = host.querySelector('.milkdown-code-block');
          const cm = host.querySelector('.cm-editor');
          const scroller = host.querySelector<HTMLElement>(
            '[data-chat-thread-root]',
          );
          if (!code || !cm || !scroller)
            throw new Error('Missing streaming code view');
          let frames = 0;
          let backwardRequest = 0;
          let missingFrames = 0;
          let placeholderFrames = 0;
          let removals = 0;
          let inputEvents = 0;
          let frame = 0;
          const descriptor = Object.getOwnPropertyDescriptor(
            Element.prototype,
            'scrollTop',
          );
          const getScrollTop = descriptor?.get;
          const setScrollTop = descriptor?.set;
          if (!getScrollTop || !setScrollTop)
            throw new Error('Missing native scrollTop accessors');
          // Separate explicit scroll requests from native height clamping.
          Object.defineProperty(scroller, 'scrollTop', {
            configurable: true,
            get: () => getScrollTop.call(scroller),
            set: (value: number) => {
              backwardRequest = Math.max(
                backwardRequest,
                getScrollTop.call(scroller) - value,
              );
              setScrollTop.call(scroller, value);
            },
          });
          const sample = () => {
            frames++;
            if (
              host.querySelector('.milkdown-code-block') !== code ||
              host.querySelector('.cm-editor') !== cm
            )
              missingFrames++;
            if (host.querySelector('.milkdown-code-block-placeholder'))
              placeholderFrames++;
            frame = requestAnimationFrame(sample);
          };
          const observer = new MutationObserver((records) => {
            for (const record of records) {
              for (const removed of record.removedNodes) {
                if (removed.contains(code) || removed.contains(cm)) removals++;
              }
            }
          });
          const onInput = () => inputEvents++;
          const inputTypes = ['pointerdown', 'wheel', 'touchstart', 'keydown'];
          for (const type of inputTypes)
            host.addEventListener(type, onInput, true);
          observer.observe(host, { subtree: true, childList: true });
          sample();
          try {
            for (const content of chunks) {
              window.latexFixture.render(content, true);
              await new Promise((resolve) => setTimeout(resolve, 65));
            }
            await new Promise((resolve) => setTimeout(resolve, 200));
          } finally {
            cancelAnimationFrame(frame);
            Reflect.deleteProperty(scroller, 'scrollTop');
            observer.disconnect();
            for (const type of inputTypes)
              host.removeEventListener(type, onInput, true);
          }
          return {
            missingFrames,
            placeholderFrames,
            removals,
            inputEvents,
            backwardRequest,
            frames,
          };
        },
        Array.from({ length: 60 }, (_, i) => source(i + 4)),
      );
      expect(observation.frames).toBeGreaterThan(60);
      expect(observation.inputEvents).toBe(0);
      expect(observation.missingFrames).toBe(0);
      expect(observation.placeholderFrames).toBe(0);
      expect(observation.removals).toBe(0);
      expect(observation.backwardRequest).toBeLessThanOrEqual(1);
      await expect(host.locator('.cm-line').last()).toHaveText(
        'const line_62 = "streamed payload 62";',
      );
      await expect
        .poll(() =>
          scroller.evaluate(
            (element) =>
              element.scrollHeight - element.scrollTop - element.clientHeight,
          ),
        )
        .toBeLessThanOrEqual(1);
      const bottom = await scroller.evaluate((element) => element.scrollTop);
      await scroller.hover();
      await page.mouse.wheel(0, -300);
      await expect
        .poll(() => scroller.evaluate((element) => element.scrollTop))
        .toBeLessThan(bottom - 100);
      const readingTop = await scroller.evaluate(
        (element) => element.scrollTop,
      );
      const readingMovement = await scroller.evaluate(
        async (element, { content, top }) => {
          let movement = 0;
          let frame = 0;
          const sample = () => {
            movement = Math.max(movement, Math.abs(element.scrollTop - top));
            frame = requestAnimationFrame(sample);
          };
          sample();
          try {
            window.latexFixture.render(content, true);
            await new Promise((resolve) => setTimeout(resolve, 300));
          } finally {
            cancelAnimationFrame(frame);
          }
          return movement;
        },
        { content: source(66), top: readingTop },
      );
      expect(readingMovement).toBeLessThanOrEqual(2);
    });
  });
}

for (const input of ['mouse', 'finger'] as const) {
  test(`preview text scales list headings and rendered fences once (${input})`, async ({
    page,
  }) => {
    await mount(page, 'light', input);
    const markdown = [
      ...Array.from({ length: 6 }, (_, index) => {
        const heading = `${'#'.repeat(index + 1)} Heading ${index + 1}`;
        return `- ${heading}\n\n1. ${heading}\n\n   - ${heading}`;
      }),
      '```text\nTop-level fence\n```',
      '1. List item\n\n   ```text\n   Nested fence\n   ```',
    ].join('\n\n');
    await page.evaluate(
      (content) => window.latexFixture.render(content, false),
      markdown,
    );
    const host = page.locator('#latex-fixture');
    await expect(host.locator('li :is(h1, h2, h3, h4, h5, h6)')).toHaveCount(
      18,
    );
    await host.locator('.milkdown-code-block').last().scrollIntoViewIfNeeded();
    await expect(host.locator('.cm-line')).toHaveText([
      'Top-level fence',
      'Nested fence',
    ]);
    const typography = () =>
      host
        .locator(
          'li :is(h1, h2, h3, h4, h5, h6), .milkdown-code-block .cm-content',
        )
        .evaluateAll((elements) =>
          elements.map((element) => {
            const style = getComputedStyle(element);
            return {
              size: parseFloat(style.fontSize),
              lineRatio:
                parseFloat(style.lineHeight) / parseFloat(style.fontSize),
              family: style.fontFamily,
            };
          }),
        );
    const baseline = await typography();
    expect(baseline).toHaveLength(20);
    for (const [index, multiplier] of [
      1.715, 1.375, 1.2, 1.085, 1, 0.915,
    ].entries()) {
      for (let item = 0; item < 3; item++) {
        expect(baseline[index * 3 + item].size).toBeCloseTo(14 * multiplier, 2);
      }
    }
    expect(baseline[18].size).toBe(16);
    expect(baseline[19].size).toBe(14);
    for (const scale of [0.7, 2, 1]) {
      await host.evaluate(
        (element, value) =>
          element.style.setProperty('--preview-text-scale', String(value)),
        scale,
      );
      const scaled = await typography();
      scaled.forEach((style, index) => {
        expect(style.size).toBeCloseTo(baseline[index].size * scale, 2);
        expect(style.lineRatio).toBeCloseTo(baseline[index].lineRatio, 2);
        expect(style.family).toBe(baseline[index].family);
      });
    }
  });
}

test('ordinary code stays literal and invalid explicit math can recover', async ({
  page,
}) => {
  await mount(page, 'light', 'mouse');
  const host = page.locator('#latex-fixture');
  for (const language of ['latex', 'tex', 'text', '']) {
    const body = String.raw`\frac{a}{b}
$x$ and $$y$$ and \(z\) and \[w\]
<img src=x onerror="window.unexpectedImage = true">`;
    await page.evaluate(
      (content) => window.latexFixture.render(content, false),
      `\`\`\`${language}\n${body}\n\`\`\``,
    );
    await expect(host.locator('.cm-line')).toHaveText(body.split('\n'));
    await expect(host.locator('.katex, img, .preview-panel')).toHaveCount(0);
  }
  await page.evaluate(() =>
    window.latexFixture.render('$$\n\\frac{a}{\n$$', true),
  );
  await expect(host.locator('.katex-error')).toHaveCount(1);
  await page.evaluate(() =>
    window.latexFixture.render('Inline \\(x\\).\n\n\\[\\frac{a}{b}\\]', false),
  );
  await expect(host.locator('.katex-error')).toHaveCount(0);
  await expect(host.locator('.katex')).toHaveCount(2);
});
