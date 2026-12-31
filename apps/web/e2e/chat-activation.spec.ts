// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { writeFile } from 'node:fs/promises';

import { expect, test, type Page } from '@playwright/test';

import { sampleReadingLine } from './readingLine';
import { completionParts } from '../src/pages/playground/completionParts';

const panel = (page: Page, id = 'a') =>
  page.locator(`[data-activation-panel="${id}"]`);
const scroll = (page: Page) => page.locator('[data-chat-thread-root]:visible');
async function settle(page: Page) {
  await page.waitForTimeout(400);
}
async function anchor(page: Page) {
  return scroll(page).evaluate((element) => {
    const top = element.getBoundingClientRect().top;
    const row = [
      ...element.querySelectorAll<HTMLElement>('[data-chat-message-id]'),
    ].find((item) => item.getBoundingClientRect().bottom > top + 1);
    if (!row?.dataset.chatMessageId) throw new Error('No reading anchor');
    return {
      id: row.dataset.chatMessageId,
      offset: row.getBoundingClientRect().top - top,
    };
  });
}
async function drift(page: Page, saved: { id: string; offset: number }) {
  return scroll(page).evaluate((element, previous) => {
    const row = [
      ...element.querySelectorAll<HTMLElement>('[data-chat-message-id]'),
    ].find((item) => item.dataset.chatMessageId === previous.id);
    return row
      ? Math.abs(
          row.getBoundingClientRect().top -
            element.getBoundingClientRect().top -
            previous.offset,
        )
      : Infinity;
  }, saved);
}
async function go(page: Page, ratio: number) {
  await scroll(page).evaluate((element, fraction) => {
    const target = (element.scrollHeight - element.clientHeight) * fraction;
    element.dispatchEvent(
      new WheelEvent('wheel', {
        bubbles: true,
        deltaY: target > element.scrollTop ? 100 : -100,
      }),
    );
    element.scrollTop = target;
  }, ratio);
  await settle(page);
}
async function open(page: Page) {
  await page.goto('/playground/chat-performance?mode=activation&turns=100');
  await expect(panel(page)).toBeVisible();
  await expect(
    panel(page).locator('[data-chat-message-id="a-turn-100-answer"] h3'),
  ).toBeVisible();
  await settle(page);
}
test.beforeEach(async ({ page }, info) => {
  test.skip(
    info.config.metadata.chatActivationProduction !== true,
    'Requires production activation config',
  );
  await page.route('**/api/**', (route) =>
    route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({
        error: { code: 'fixture_offline', message: 'No backend in fixture' },
      }),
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
});

test('chat block grips follow hover across prose runs and support dragging out', async ({
  page,
}) => {
  await open(page);
  const answer = panel(page).locator(
    '[data-chat-message-id="a-turn-100-answer"]',
  );
  const grips = answer.locator('.milkdown-block-handle');
  await answer.locator('h3').hover();
  await expect(grips.first()).toHaveCSS('opacity', '1');
  await answer.getByText('This second assistant message').hover();
  await expect(grips.last()).toHaveCSS('opacity', '1');
  await expect(grips.first()).toHaveCSS('opacity', '0');
  await expect(grips.first()).toHaveCSS('pointer-events', 'none');

  const target = page.getByRole('navigation', { name: 'Fixture tabs' });
  await target.evaluate((element) => {
    element.addEventListener('dragover', (event) => event.preventDefault());
    element.addEventListener('drop', (event) => {
      event.preventDefault();
      element.dataset.dropped = event.dataTransfer?.getData(
        'application/x-huabu-dnd',
      );
    });
  });
  await grips.last().hover();
  await expect(grips.last()).toHaveCSS('opacity', '1');
  // Cross the host boundary on the first move after pressing the grip.
  await grips.last().dragTo(target);
  await expect(target).toHaveAttribute(
    'data-dropped',
    /This second assistant message/,
  );
  await settle(page);
  await expect(grips.last()).toHaveCSS('opacity', '0');
  await expect(grips.last()).toHaveCSS('pointer-events', 'none');
});

for (const width of [1280, 390]) {
  test(`compact return control stays stable while scrolling at ${width}px`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height: 800 });
    await open(page);
    const button = panel(page).getByRole('button', {
      name: 'Back to bottom',
      exact: true,
    });
    const move = async (gap: number) => {
      await scroll(page).evaluate((element, distance) => {
        element.dispatchEvent(
          new WheelEvent('wheel', { bubbles: true, deltaY: -10 }),
        );
        element.scrollTop =
          element.scrollHeight - element.clientHeight - distance;
      }, gap);
      await settle(page);
    };
    await expect(button).toHaveCount(0);
    await move(100);
    await expect(button).toHaveCount(0);
    await move(200);
    await expect(button).toBeVisible();
    await expect(button).toHaveText('');
    const bounds = await button.boundingBox();
    expect(bounds?.width).toBe(32);
    expect(bounds?.height).toBe(32);
    for (const gap of [150, 100, 60]) {
      await move(gap);
      await expect(button).toBeVisible();
      expect(await button.boundingBox()).toEqual(bounds);
    }
    await move(40);
    await expect(button).toHaveCount(0);
    await move(100);
    await expect(button).toHaveCount(0);
    await go(page, 0.4);
    await page.screenshot({ path: info.outputPath('return-arrow.png') });
    await button.focus();
    await button.press('Enter');
    await settle(page);
    await expect(button).toHaveCount(0);
    await go(page, 0.4);
    await page.getByRole('button', { name: 'Start turn', exact: true }).click();
    const newMessage = panel(page).getByRole('button', {
      name: 'New message',
      exact: true,
    });
    await expect(newMessage).toBeVisible();
    await expect(newMessage).toHaveText('New message');
    await expect(newMessage.locator('svg')).toBeVisible();
    await settle(page);
    await page.screenshot({ path: info.outputPath('return-new-message.png') });
    await panel(page)
      .getByRole('button', { name: 'Go to previous question' })
      .click();
    await settle(page);
    await expect(newMessage).toBeVisible();
    await newMessage.click();
    await settle(page);
    expect(
      await scroll(page).evaluate(
        (element) =>
          element.scrollHeight - element.scrollTop - element.clientHeight,
      ),
    ).toBeLessThanOrEqual(2);
    await expect(newMessage).toHaveCount(0);
  });
}

test('bounded rich DOM, history stays still and explicit latest resumes following', async ({
  page,
}) => {
  await open(page);
  expect(
    await scroll(page).evaluate(
      (element) =>
        element.scrollHeight - element.clientHeight - element.scrollTop,
    ),
  ).toBeLessThanOrEqual(2);
  expect(
    await panel(page).locator('[data-chat-message-id]').count(),
  ).toBeLessThan(30);
  await go(page, 0.4);
  const saved = await anchor(page);
  await page.getByRole('button', { name: 'Start turn', exact: true }).click();
  await settle(page);
  expect(await drift(page, saved)).toBeLessThanOrEqual(2);
  await page.getByRole('button', { name: 'New message', exact: true }).click();
  await settle(page);
  await page
    .getByRole('button', { name: 'Complete turn', exact: true })
    .click();
  await settle(page);
  await page.getByRole('button', { name: 'Start turn', exact: true }).click();
  await settle(page);
  expect(
    await scroll(page).evaluate(
      (element) =>
        element.scrollHeight - element.clientHeight - element.scrollTop,
    ),
  ).toBeLessThanOrEqual(2);
});

test('sending at bottom follows streamed growth until upward scrolling, then resumes explicitly', async ({
  page,
}) => {
  await open(page);
  await page.getByRole('button', { name: 'Start turn', exact: true }).click();
  await settle(page);
  await page
    .getByRole('button', { name: 'Append output', exact: true })
    .click();
  await settle(page);
  expect(
    await scroll(page).evaluate(
      (element) =>
        element.scrollHeight - element.clientHeight - element.scrollTop,
    ),
  ).toBeLessThanOrEqual(2);
  await go(page, 0.6);
  const saved = await anchor(page);
  await page
    .getByRole('button', { name: 'Append output', exact: true })
    .click();
  await settle(page);
  expect(await drift(page, saved)).toBeLessThanOrEqual(2);
  await page.getByRole('button', { name: 'New message', exact: true }).click();
  await settle(page);
  await page
    .getByRole('button', { name: 'Append output', exact: true })
    .click();
  await settle(page);
  expect(
    await scroll(page).evaluate(
      (element) =>
        element.scrollHeight - element.clientHeight - element.scrollTop,
    ),
  ).toBeLessThanOrEqual(2);
});

for (const submit of ['button', 'enter'] as const) {
  test(`sending a multiline draft via ${submit} follows to the bottom`, async ({
    page,
  }) => {
    await open(page);
    const input = panel(page).locator('textarea');
    await input.fill('A long draft line.\n'.repeat(12));
    await settle(page);
    if (submit === 'button')
      await panel(page)
        .getByRole('button', { name: 'Send', exact: true })
        .click();
    else await input.press('Enter');
    await settle(page);
    expect(
      await scroll(page).evaluate(
        (element) =>
          element.scrollHeight - element.scrollTop - element.clientHeight,
      ),
    ).toBeLessThanOrEqual(2);
    await page
      .getByRole('button', { name: 'Append output', exact: true })
      .click();
    await settle(page);
    expect(
      await scroll(page).evaluate(
        (element) =>
          element.scrollHeight - element.scrollTop - element.clientHeight,
      ),
    ).toBeLessThanOrEqual(2);
  });
}

test('composing and sending a multiline draft while reading history preserves its anchor', async ({
  page,
}) => {
  await open(page);
  await go(page, 0.4);
  await expect(
    scroll(page).locator('[data-chat-loading-indicator]'),
  ).toHaveCount(0);
  const saved = await anchor(page);
  await panel(page).locator('textarea').fill('A long draft line.\n'.repeat(12));
  await settle(page);
  expect(await drift(page, saved)).toBeLessThanOrEqual(2);
  await panel(page).getByRole('button', { name: 'Send', exact: true }).click();
  await settle(page);
  expect(await drift(page, saved)).toBeLessThanOrEqual(2);
  await page
    .getByRole('button', { name: 'Append output', exact: true })
    .click();
  await settle(page);
  expect(await drift(page, saved)).toBeLessThanOrEqual(2);
});

test('returning to a following tab restores its bookmark instead of following background output', async ({
  page,
}) => {
  await open(page);
  await page.getByRole('button', { name: 'Start turn', exact: true }).click();
  await settle(page);
  const saved = await anchor(page);
  await page.getByRole('button', { name: 'Tab B', exact: true }).click();
  await page
    .getByRole('button', { name: 'Add background turn to A', exact: true })
    .click();
  await page.getByRole('button', { name: 'Tab A', exact: true }).click();
  await settle(page);
  expect(await drift(page, saved)).toBeLessThanOrEqual(2);
});

for (const remount of [false, true]) {
  test(`restores reading after ${remount ? 'LRU eviction' : 'retained Activity'} and background output`, async ({
    page,
  }) => {
    await open(page);
    await go(page, 0.4);
    const saved = await anchor(page);
    await page.getByRole('button', { name: 'Tab B', exact: true }).click();
    if (remount)
      await page.getByRole('button', { name: 'Tab C', exact: true }).click();
    await page
      .getByRole('button', { name: 'Add background turn to A', exact: true })
      .click();
    await page.getByRole('button', { name: 'Tab A', exact: true }).click();
    await settle(page);
    expect(await drift(page, saved)).toBeLessThanOrEqual(2);
    await expect(
      page.getByRole('button', {
        name: 'Back to last reading position',
        exact: true,
      }),
    ).toHaveCount(0);
  });
}

test('late image above the reading anchor does not move the reader', async ({
  page,
}) => {
  await open(page);
  await go(page, 0.4);
  const saved = await anchor(page);
  await scroll(page).evaluate((element, id) => {
    const rows = [
      ...element.querySelectorAll<HTMLElement>('[data-chat-message-id]'),
    ];
    const index = rows.findIndex((row) => row.dataset.chatMessageId === id);
    const previous = rows[index - 1];
    if (!previous) throw new Error('No overscan row above the anchor');
    const image = document.createElement('div');
    image.style.height = '900px';
    previous.append(image);
  }, saved.id);
  await settle(page);
  expect(await drift(page, saved)).toBeLessThanOrEqual(2);
});

test('narrow chat stays inside viewport', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page);
  const sizes = await scroll(page).evaluate((element) => ({
    width: element.clientWidth,
    content: element.scrollWidth,
  }));
  expect(sizes.content).toBeLessThanOrEqual(sizes.width);
  await page.screenshot({
    path: 'test-results/chat-activation/manual-chat-narrow.png',
  });
});

for (const gesture of ['scrollbar', 'wheel'] as const) {
  test(`large ${gesture} jumps hold a stable loading surface until rich rows settle`, async ({
    page,
  }) => {
    await open(page);
    const samples = await scroll(page).evaluate(async (element, gesture) => {
      if (gesture === 'scrollbar')
        element.dispatchEvent(
          new PointerEvent('pointerdown', {
            bubbles: true,
            clientX: element.getBoundingClientRect().right - 1,
          }),
        );
      const samples: Array<{ loading: boolean; placeholders: number }> = [];
      for (let step = 0; step < 36; step++) {
        if (gesture === 'wheel')
          element.dispatchEvent(
            new WheelEvent('wheel', { bubbles: true, deltaY: -900 }),
          );
        element.scrollTop =
          (element.scrollHeight - element.clientHeight) * (0.85 - step * 0.015);
        await new Promise((resolve) => setTimeout(resolve, 25));
        samples.push({
          loading: !!element.parentElement?.querySelector(
            '[data-chat-scroll-loading]',
          ),
          placeholders: element.querySelectorAll('[data-chat-seek-placeholder]')
            .length,
        });
      }
      window.dispatchEvent(new PointerEvent('pointerup'));
      return samples;
    }, gesture);
    const firstLoading = samples.findIndex((sample) => sample.loading);
    expect(firstLoading).toBeGreaterThanOrEqual(0);
    expect(samples.slice(firstLoading).every((sample) => sample.loading)).toBe(
      true,
    );
    expect(samples.some((sample) => sample.placeholders > 0)).toBe(true);
    await expect(page.locator('[data-chat-scroll-loading]')).toHaveCount(0);
    await expect(
      scroll(page).locator('[data-chat-seek-placeholder]'),
    ).toHaveCount(0);
    const saved = await anchor(page);
    await settle(page);
    expect(await drift(page, saved)).toBeLessThanOrEqual(2);
  });
}

test.describe('ChatView turn boundary', () => {
  test.use({ hasTouch: true, viewport: { width: 820, height: 900 } });

  for (const steps of [18, 6]) {
    for (const mode of ['virtual', 'materialized'] as const) {
      test(`crosses a cached user input by touch (${mode}, ${steps} steps)`, async ({
        page,
      }, info) => {
        await page.goto('/playground/chat-performance?mode=activation&turns=3');
        const viewport = scroll(page);
        await expect(panel(page)).toHaveAttribute('data-cached-messages', '9');
        await expect(
          viewport.locator('[data-chat-message-id="a-turn-3-answer"] h3'),
        ).toBeVisible();
        await page
          .getByRole('button', { name: 'Append output', exact: true })
          .dblclick();
        if (mode === 'materialized') {
          await viewport.evaluate((el) =>
            el.dispatchEvent(new Event('chat-find-open')),
          );
          await expect(viewport.locator('[data-chat-message-id]')).toHaveCount(
            9,
          );
        }
        await settle(page);
        await viewport.evaluate((el) => {
          const tail = el.querySelector(
            '[data-chat-message-id="a-turn-3-answer"]',
          );
          if (!tail || tail.clientHeight < el.clientHeight * 2)
            throw new Error('Expected a tall answer');
          el.dispatchEvent(
            new WheelEvent('wheel', { bubbles: true, deltaY: -1 }),
          );
          el.scrollTop +=
            tail.getBoundingClientRect().top -
            el.getBoundingClientRect().top +
            550;
        });
        await settle(page);
        await expect(
          viewport.locator('[data-chat-loading-indicator]'),
        ).toHaveCount(0);
        const rect = await viewport.boundingBox();
        if (!rect) throw new Error('No chat viewport');
        const sampling = viewport.evaluate(async (el) => {
          const samples = [];
          const start = performance.now();
          const identities = new Map<Element, number>();
          const previousAnswer = () =>
            el.querySelector('[data-chat-message-id="a-turn-2-answer"]');
          const originalHeading = previousAnswer()?.querySelector('h3');
          while (
            !el.hasAttribute('data-sampling-done') &&
            performance.now() - start < 12000
          ) {
            await new Promise(requestAnimationFrame);
            const view = el.getBoundingClientRect();
            const previous = previousAnswer();
            const visible = [];
            for (const row of el.querySelectorAll<HTMLElement>(
              '[data-chat-message-id]',
            )) {
              const bounds = row.getBoundingClientRect();
              if (bounds.bottom <= view.top || bounds.top >= view.bottom)
                continue;
              if (!identities.has(row)) identities.set(row, identities.size);
              visible.push({
                id: row.dataset.chatMessageId,
                node: identities.get(row),
                top: bounds.top - view.top,
                placeholder: row.hasAttribute('data-chat-seek-placeholder'),
              });
            }
            samples.push({
              ms: performance.now() - start,
              priorHeight: previous?.getBoundingClientRect().height,
              priorReady: !!previous?.querySelector('h3'),
              retained: !!originalHeading && originalHeading.isConnected,
              visible,
              overlay: !!el.querySelector('[data-chat-scroll-loading]'),
            });
          }
          return samples;
        });
        const client = await page.context().newCDPSession(page);
        const x = rect.x + rect.width / 2;
        for (let swipe = 0; swipe < 4; swipe++) {
          for (let step = 0; step <= steps; step++) {
            await client.send('Input.dispatchTouchEvent', {
              type: step === 0 ? 'touchStart' : 'touchMove',
              touchPoints: [
                { x, y: rect.y + rect.height * (0.15 + (0.65 * step) / steps) },
              ],
            });
            await page.waitForTimeout(12);
          }
          await page.waitForTimeout(85);
          await client.send('Input.dispatchTouchEvent', {
            type: 'touchEnd',
            touchPoints: [],
          });
        }
        await client.detach();
        await settle(page);
        await viewport.evaluate((el) =>
          el.setAttribute('data-sampling-done', ''),
        );
        const samples = await sampling;
        await info.attach('boundary-samples', {
          body: JSON.stringify(samples),
          contentType: 'application/json',
        });
        const user = samples.flatMap((s) =>
          s.visible.filter((r) => r.id === 'a-turn-3-user'),
        );
        const metrics = {
          samples: samples.length,
          priorReadyAtStart: samples[0].priorReady,
          priorHeights: [...new Set(samples.map((s) => s.priorHeight))],
          retained: samples.every((s) => s.retained),
          reversePx: Math.max(
            0,
            ...samples.flatMap((sample, index) =>
              sample.visible.map((row) => {
                const previous = samples[index - 1]?.visible.find(
                  (item) => item.node === row.node,
                );
                return previous ? previous.top - row.top : 0;
              }),
            ),
          ),
          placeholderFrames: samples.filter((s) =>
            s.visible.some((r) => r.placeholder),
          ).length,
          userPlaceholderFrames: user.filter((r) => r.placeholder).length,
          userNodes: new Set(user.map((r) => r.node)).size,
          overlayFrames: samples.filter((s) => s.overlay).length,
        };
        console.log(mode, steps, metrics);
        expect(metrics.retained).toBe(true);
        expect(samples[0].visible.map((r) => r.id)).toEqual([
          'a-turn-3-answer',
        ]);
        expect(user.length).toBeGreaterThan(0);
        expect(
          samples.some((s) =>
            s.visible.some((r) => r.id === 'a-turn-2-answer' && !r.placeholder),
          ),
        ).toBe(true);
        expect(metrics.overlayFrames).toBe(0);
        expect(metrics.placeholderFrames).toBe(0);
        expect(metrics.userNodes).toBe(1);
      });
    }
  }
});

test('ordinary fast wheel scrolling keeps cached content without skeletons or loading', async ({
  page,
}) => {
  await open(page);
  const { samples, travel } = await scroll(page).evaluate(async (element) => {
    const start = element.scrollTop;
    const samples: Array<{
      overlay: boolean;
      placeholders: number;
      indicators: number;
    }> = [];
    for (let step = 0; step < 36; step++) {
      element.dispatchEvent(
        new WheelEvent('wheel', { bubbles: true, deltaY: -300 }),
      );
      element.scrollTop -= 300;
      await new Promise((resolve) => setTimeout(resolve, 25));
      samples.push({
        overlay: !!element.querySelector('[data-chat-scroll-loading]'),
        placeholders: element.querySelectorAll('[data-chat-seek-placeholder]')
          .length,
        indicators: element.querySelectorAll('[data-loading-spinner]').length,
      });
    }
    return { samples, travel: start - element.scrollTop };
  });
  expect(travel).toBeGreaterThan(3000);
  expect(samples.every((sample) => !sample.overlay)).toBe(true);
  expect(samples.every((sample) => sample.placeholders === 0)).toBe(true);
  expect(samples.every((sample) => sample.indicators === 0)).toBe(true);
  await expect(
    scroll(page).locator('[data-chat-seek-placeholder]'),
  ).toHaveCount(0);
  await expect(
    scroll(page).locator('[data-chat-loading-indicator]'),
  ).toHaveCount(0);
  const saved = await anchor(page);
  await settle(page);
  expect(await drift(page, saved)).toBeLessThanOrEqual(2);
});

test('streamed long answers keep the reader still and restore within a tall message', async ({
  page,
}) => {
  await open(page);
  const saved = await anchor(page);
  await page
    .getByRole('button', { name: 'Append output', exact: true })
    .click();
  await settle(page);
  expect(await drift(page, saved)).toBeLessThanOrEqual(2);
  await go(page, 1);
  // Read inside the tall answer, not at the scroll limit where a shorter
  // remounted layout must clamp the offset.
  await scroll(page).evaluate((element) => {
    element.scrollTop -= 100;
  });
  await settle(page);
  const inside = await anchor(page);
  expect(inside.offset).toBeLessThan(-500);
  await page.getByRole('button', { name: 'Tab B', exact: true }).click();
  await page.getByRole('button', { name: 'Tab C', exact: true }).click();
  await page.getByRole('button', { name: 'Tab A', exact: true }).click();
  await settle(page);
  expect(await drift(page, inside)).toBeLessThanOrEqual(2);
});

test('restores a message offset when a hidden tab returns at a different width', async ({
  page,
}) => {
  await open(page);
  await go(page, 0.4);
  const saved = await anchor(page);
  await page.getByRole('button', { name: 'Tab B', exact: true }).click();
  await page.setViewportSize({ width: 650, height: 800 });
  await page.getByRole('button', { name: 'Tab A', exact: true }).click();
  await settle(page);
  expect(await drift(page, saved)).toBeLessThanOrEqual(2);
});

const historyAnswer = (turn: number) =>
  `## Answer ${turn}\n\n${'A paragraph of readable history.\n\n'.repeat(8)}`;

test.describe('mobile text diagrams', () => {
  test.use({ hasTouch: true, isMobile: true });
  test('wide text diagrams scroll inside the fence while code wraps on narrow screens', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 800 });
    const line = `│${'  left    right  '.repeat(8)}│`;
    const code = `const name = "${'x'.repeat(160)}";`;
    await page.route('**/api/agent/history/*/page?*', (route) =>
      route.fulfill({
        json: {
          threadId: 'chat-performance-thread',
          turns: [
            {
              id: 'diagram',
              messages: [
                { role: 'user', content: 'Draw a diagram' },
                {
                  role: 'assistant',
                  parts: [
                    {
                      kind: 'text',
                      text: `\`\`\`text\n${line}\n\`\`\`\n\n> \`\`\`text\n> ${line}\n> \`\`\`\n\n\`\`\`ts\n${code}\n\`\`\``,
                    },
                  ],
                },
              ],
            },
          ],
          hasMore: false,
        },
      }),
    );
    await page.goto('/playground/chat-performance?mode=history');
    const viewport = scroll(page);
    const fences = viewport.locator('section[data-cv-block] pre');
    const pre = fences.first();
    const ordinary = fences.last();
    await expect(ordinary).toHaveJSProperty('textContent', code);
    expect(
      await ordinary.evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBe(0);
    expect(
      await ordinary.evaluate(
        (el) => el.clientHeight / parseFloat(getComputedStyle(el).lineHeight),
      ),
    ).toBeGreaterThan(1);
    await expect(pre).toBeVisible();
    const row = pre.locator('code > span').first();
    await expect(row).toHaveJSProperty('textContent', line);
    const nested = viewport.locator('.cm-scroller');
    await expect(nested).toBeVisible();
    await expect(nested.locator('.cm-line')).toHaveJSProperty(
      'textContent',
      line,
    );
    for (const source of [row, nested.locator('.cm-line')]) {
      await expect(source).toHaveCSS('white-space', 'pre');
    }
    const client = await page.context().newCDPSession(page);
    for (const scroller of [pre, nested]) {
      const { x, y } = await scroller.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return {
          x: rect.left + rect.width * 0.8,
          y: rect.top + rect.height / 2,
        };
      });
      for (let step = 0; step <= 6; step++) {
        await client.send('Input.dispatchTouchEvent', {
          type: step === 0 ? 'touchStart' : 'touchMove',
          touchPoints: [{ x: x - step * 20, y }],
        });
      }
      await client.send('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        touchPoints: [],
      });
      await expect
        .poll(() => scroller.evaluate((el) => el.scrollLeft))
        .toBeGreaterThan(0);
    }
    expect(
      await viewport.evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBe(0);
  });
});

async function mockHistory(
  page: Page,
  failure?: {
    nextOlder?: boolean;
    delayMs?: number;
    short?: boolean;
    total?: number;
    probe?: 'prepend' | 'balance' | 'prose' | 'seams';
    waitForOlder?: Promise<void>;
  },
) {
  const requests: string[] = [];
  await page.route('**/api/agent/history/*/page?*', async (route) => {
    const url = new URL(route.request().url());
    const before = url.searchParams.get('before');
    requests.push(before ?? 'latest');
    if (before) await failure?.waitForOlder;
    if (failure?.delayMs)
      await new Promise((resolve) => setTimeout(resolve, failure.delayMs));
    if (before && failure?.nextOlder) {
      failure.nextOlder = false;
      await route.fulfill({
        status: 503,
        json: {
          code: 'offline',
          message: 'History temporarily unavailable',
        },
      });
      return;
    }
    const end = before ? Number(before) : (failure?.total ?? 60);
    const start = Math.max(0, end - Number(url.searchParams.get('limit')));
    await route.fulfill({
      json: {
        threadId: 'chat-performance-thread',
        turns: Array.from({ length: end - start }, (_, index) => {
          const turn = start + index;
          return {
            id: `turn-${turn}`,
            messages: [
              {
                role: 'user',
                content:
                  (failure?.probe === 'prepend' && turn === 3) ||
                  failure?.probe === 'seams'
                    ? Array.from(
                        { length: 20 },
                        (_, i) => `Question ${turn} line ${i}`,
                      ).join('\n')
                    : `Question ${turn}`,
              },
              {
                role: 'assistant',
                parts: [
                  {
                    kind: 'text',
                    text:
                      failure?.probe === 'balance' && turn === 3
                        ? '```text\n' +
                          Array.from(
                            { length: 60 },
                            (_, i) => `source row ${i}`,
                          ).join('\n') +
                          '\n```'
                        : failure?.probe === 'prose' && turn === 3
                          ? Array.from(
                              { length: 50 },
                              (_, i) => `Reading paragraph ${i}.`,
                            ).join('\n\n')
                          : failure?.short
                            ? `Answer ${turn}`
                            : historyAnswer(turn),
                  },
                ],
              },
            ],
          };
        }),
        before: start ? String(start) : undefined,
        hasMore: start > 0,
      },
    });
  });
  return requests;
}

for (const probe of ['prepend', 'balance', 'prose'] as const) {
  for (const moving of [false, true]) {
    test(`reading line ${probe} ${moving ? 'moving' : 'idle'}`, async ({
      page,
    }, info) => {
      await page.setViewportSize({ width: 390, height: 768 });
      const prototype = process.env.READING_BASELINE !== '1';
      const run = async (change: boolean) => {
        let release!: () => void;
        const waitForOlder = new Promise<void>((resolve) => {
          release = resolve;
        });
        const requests = await mockHistory(page, {
          total: 6,
          probe,
          waitForOlder,
        });
        await page.goto(
          `/playground/chat-performance?mode=history&reading=${prototype ? 'lab' : 'off'}`,
        );
        if (probe === 'prepend' && process.env.READING_FIXED_GAP === '1') {
          await page.addStyleTag({
            content: `[data-chat-message-id="turn-3:0"] [data-chat-user-message] {margin-top:12px!important} [data-chat-message-id="turn-3:0"] [data-chat-user-message]>div {margin-top:8px!important}`,
          });
        }
        const viewport = scroll(page);
        await expect(
          page.getByRole('button', { name: 'Go to previous question' }),
        ).toBeVisible();
        await settle(page);
        await viewport.evaluate((el, kind) => {
          el.dispatchEvent(
            new WheelEvent('wheel', { bubbles: true, deltaY: -1 }),
          );
          el.scrollTop =
            kind === 'prepend' ? 150 : kind === 'prose' ? 800 : 420;
        }, probe);
        await settle(page);
        if (probe === 'prepend')
          await expect.poll(() => requests.length).toBe(2);
        const result = await sampleReadingLine(
          page,
          viewport,
          probe,
          moving,
          change,
          release,
        );
        if (change && probe === 'prepend')
          await expect(
            page.locator('[data-chat-history-fixture]'),
          ).toHaveAttribute('data-pages', '2');
        release();
        await page.unroute('**/api/agent/history/*/page?*');
        return result;
      };
      const control = await run(false);
      const trial = await run(true);
      const residual = trial.frames.map(
        ({ y }, i) =>
          y - trial.frames[0].y - (control.frames[i].y - control.frames[0].y),
      );
      const peak = Math.max(...residual.map(Math.abs));
      const steady = residual[residual.length - 1];
      const reference = new Map(control.painted.map((s) => [s.step, s.y]));
      const paired = trial.painted.flatMap(({ step, y }) => {
        const baseline = reference.get(step);
        return typeof baseline !== 'number' || y === null
          ? []
          : [{ step, diff: y - baseline }];
      });
      expect(paired[0]?.step).toBeLessThan(5);
      const paintErrors = paired.map((p) => p.diff - paired[0].diff);
      const metrics = {
        probe,
        moving,
        prototype,
        peak,
        steady,
        hidden: trial.frames.filter((f) => f.hidden).length,
        gaps: trial.frames.filter((f) => f.dt > 25).length,
        late: trial.writes.filter((w) => w.frame > 32).length,
        paint: {
          peak: Math.max(...paintErrors.map(Math.abs)),
          end: paired[paired.length - 1].step >= 50 ? paintErrors.at(-1) : null,
          hidden: trial.painted.filter((s) => s.y === null).length,
          missed: 56 - new Set(trial.painted.map((s) => s.step)).size,
          paired: paired.length,
        },
      };
      console.log(JSON.stringify(metrics));
      const path = info.outputPath('reading-line.json');
      await writeFile(
        path,
        JSON.stringify({ metrics, residual, paired, control, trial }),
      );
      await info.attach('reading-line.json', {
        path,
        contentType: 'application/json',
      });
      expect(
        Math.abs(
          control.frames[control.frames.length - 1].y -
            control.frames[0].y -
            (moving ? 60 : 0),
        ),
      ).toBeLessThanOrEqual(2);
      if (prototype) {
        expect(Math.abs(steady)).toBeLessThanOrEqual(1);
        expect(metrics.paint.peak).toBeLessThanOrEqual(1);
        expect(metrics.paint.hidden).toBe(0);
        expect(metrics.paint.end).not.toBeNull();
        expect(metrics.late).toBe(0);
      }
    });
  }
}
test('reading seams preserve the same prompt character across 30 consecutive pages', async ({
  page,
}, info) => {
  test.setTimeout(120000);
  await page.setViewportSize({ width: 390, height: 768 });
  const network = {
    total: 93,
    probe: 'seams' as const,
    waitForOlder: Promise.resolve(),
  };
  const requests = await mockHistory(page, network);
  await page.goto('/playground/chat-performance?mode=history&reading=lab');
  const viewport = scroll(page);
  await expect(
    page.getByRole('button', { name: /^Browsed questions/ }),
  ).toBeVisible();
  await settle(page);
  const seams = [];
  for (let turn = 90; turn > 0; turn -= 3) {
    let release!: () => void;
    network.waitForOlder = new Promise<void>((resolve) => {
      release = resolve;
    });
    await viewport.evaluate((el) => {
      el.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -1 }));
      el.scrollTop = 150;
    });
    await expect.poll(() => requests.includes(String(turn))).toBe(true);
    const target = viewport.locator(
      `[data-chat-message-id="turn-${turn}:0"] [data-chat-prompt-content]`,
    );
    await expect(target).toBeInViewport();
    await settle(page);
    const read = () =>
      target.evaluate((element, turn) => {
        const node = element.firstChild;
        const log = element.closest('[role=log]');
        const index =
          node?.textContent?.indexOf(`Question ${turn} line 10`) ?? -1;
        if (!log || !node || index < 0) throw Error('No prompt marker');
        const range = document.createRange();
        range.setStart(node, index);
        range.setEnd(node, index + 1);
        return (
          range.getBoundingClientRect().top - log.getBoundingClientRect().top
        );
      }, turn);
    const start = await read();
    release();
    await viewport.evaluate(async (el) => {
      for (let i = 0; i < 15; i++) {
        await new Promise(requestAnimationFrame);
        el.dispatchEvent(
          new WheelEvent('wheel', { bubbles: true, deltaY: -2 }),
        );
        el.scrollBy(0, -2);
      }
    });
    await expect(page.locator('[data-chat-history-fixture]')).toHaveAttribute(
      'data-pages',
      String(32 - turn / 3),
    );
    await page.waitForTimeout(170);
    await expect(target).toBeInViewport({ timeout: 1000 });
    const end = await read();
    seams.push({ turn, start, end, error: end - start - 30 });
  }
  await writeFile(info.outputPath('seams.json'), JSON.stringify(seams));
  console.log(
    'Seam residuals',
    seams.map((s) => s.error),
  );
  expect(Math.max(...seams.map((s) => Math.abs(s.error)))).toBeLessThanOrEqual(
    1,
  );
});

test.describe('reading touch', () => {
  test.use({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 390, height: 768 },
  });
  test('reversing a native drag at an older page boundary', async ({
    page,
  }) => {
    const run = async (load: boolean) => {
      let release!: () => void;
      const waitForOlder = new Promise<void>((resolve) => {
        release = resolve;
      });
      const requests = await mockHistory(page, {
        total: 6,
        probe: 'prepend',
        waitForOlder,
      });
      await page.goto('/playground/chat-performance?mode=history&reading=lab');
      const viewport = scroll(page);
      await expect(
        page.getByRole('button', { name: /^Browsed questions/ }),
      ).toBeVisible();
      await settle(page);
      await viewport.evaluate((el) => {
        el.dispatchEvent(
          new WheelEvent('wheel', { bubbles: true, deltaY: -1 }),
        );
        el.scrollTop = 150;
      });
      await expect.poll(() => requests.length).toBe(2);
      await settle(page);
      const client = await page.context().newCDPSession(page);
      const read = () =>
        viewport
          .locator(
            '[data-chat-message-id="turn-3:0"] [data-chat-prompt-content]',
          )
          .evaluate((el) => {
            const range = document.createRange();
            const node = el.firstChild;
            if (!node) throw Error('Missing question');
            const offset = el.textContent.indexOf('Question 3 line 10');
            range.setStart(node, offset);
            range.setEnd(node, offset + 1);
            return range.getBoundingClientRect().top;
          });
      const start = await read();
      for (let i = 0; i <= 20; i++) {
        await client.send('Input.dispatchTouchEvent', {
          type: i ? 'touchMove' : 'touchStart',
          touchPoints: [{ x: 185, y: 260 + Math.min(i, 20 - i) * 10 }],
        });
        if (i === 5 && load) release();
      }
      await page.waitForTimeout(200);
      await client.send('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        touchPoints: [],
      });
      await client.detach();
      await settle(page);
      if (load)
        await expect(
          page.locator('[data-chat-history-fixture]'),
        ).toHaveAttribute('data-pages', '2');
      const delta = (await read()) - start;
      release();
      await page.unroute('**/api/agent/history/*/page?*');
      return delta;
    };
    const control = await run(false);
    const actual = await run(true);
    console.log('Touch reversal', { control, actual });
    expect(Math.abs(actual - control)).toBeLessThanOrEqual(1);
  });
});

test('reading directory restores a code character after refresh', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 650 });
  await mockHistory(page, { total: 6, probe: 'balance' });
  await page.goto(
    '/playground/chat-performance?mode=history&reading=lab&completion=refresh',
  );
  const directory = page.getByRole('button', { name: /^Browsed questions/ });
  await expect(directory).toBeVisible();
  await settle(page);
  const viewport = scroll(page);
  await viewport.evaluate((el) => {
    el.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -1 }));
    el.scrollTop = 420;
  });
  await settle(page);
  const read = () =>
    viewport.getByText('source row 20', { exact: true }).evaluate((el) => {
      const range = document.createRange();
      const log = el.closest('[role=log]');
      if (!el.firstChild || !log) throw Error('Missing source character');
      range.setStart(el.firstChild, 0);
      range.setEnd(el.firstChild, 1);
      return (
        range.getBoundingClientRect().top - log.getBoundingClientRect().top
      );
    });
  const saved = await read();
  expect(saved).toBeGreaterThan(0);
  await expect(directory).toHaveText('Question 3');
  if (process.env.READING_INTERACTIVE === '1') {
    await page.pause();
    return;
  }
  await directory.click();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Question 5' })
    .click();
  await settle(page);
  await expect(
    viewport.getByText('Question 5', { exact: true }),
  ).toBeInViewport();
  await page.getByRole('button', { name: 'Refresh history' }).click();
  await settle(page);
  await page
    .getByRole('button', { name: 'Return to reading position' })
    .click();
  await settle(page);
  expect(Math.abs((await read()) - saved)).toBeLessThanOrEqual(1);
});

test('reading directory stays local to the active tab and yields to a wheel', async ({
  page,
}) => {
  await page.goto(
    '/playground/chat-performance?mode=activation&turns=12&reading=lab',
  );
  const directory = page.getByRole('button', { name: /^Browsed questions/ });
  await expect(directory).toBeVisible();
  await settle(page);
  await directory.click();
  await page.getByRole('dialog').getByRole('button').first().click();
  const back = page.getByRole('button', { name: 'Return to reading position' });
  await expect(back).toBeVisible();
  await scroll(page).evaluate((el) => {
    el.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -100 }));
    el.scrollBy(0, -100);
  });
  const row = await anchor(page);
  await settle(page);
  expect(await drift(page, row)).toBeLessThanOrEqual(1);
  await page.getByRole('button', { name: 'Tab B', exact: true }).click();
  await expect(back).toBeHidden();
  await page.getByRole('button', { name: 'Tab A', exact: true }).click();
  await expect(back).toBeVisible();
});

for (const scenario of [
  'stop',
  'stable',
  'remap',
  'edited',
  'complex',
  'complex-stable',
]) {
  test(`completion probe ${scenario}`, async ({ page }, info) => {
    let requests = 0;
    await page.route('**/api/agent/history/*/page?*', async (route) => {
      const refreshed = ++requests > 1;
      const parts = completionParts(scenario, true);
      if (scenario === 'edited')
        parts.push({ kind: 'text', text: '\n\nFinal details.' });
      if (refreshed) await new Promise((resolve) => setTimeout(resolve, 250));
      await route.fulfill({
        json: {
          threadId: 'chat-performance-thread',
          hasMore: false,
          turns: [
            {
              id: 'prior',
              messages: [
                { role: 'user', content: 'Earlier question' },
                {
                  role: 'assistant',
                  parts: [{ kind: 'text', text: 'Earlier response' }],
                },
              ],
            },
            ...(refreshed
              ? [
                  {
                    id: 'saved',
                    messages: [
                      { role: 'user', content: 'Explain the result' },
                      { role: 'assistant', parts },
                    ],
                  },
                ]
              : []),
          ],
        },
      });
    });
    await page.goto(
      `/playground/chat-performance?mode=history&completion=${scenario}`,
    );
    const viewport = scroll(page);
    await expect(viewport.getByText('Earlier response')).toBeVisible();
    await settle(page);
    const press = (name: string) =>
      page.getByRole('button', { name, exact: true }).click();
    await press('Start');
    await expect(viewport.getByText(/^Reading marker 99:/)).toBeInViewport();
    await settle(page);
    await viewport.hover();
    const distance = await viewport.evaluate((el) => el.clientHeight * 2);
    await page.mouse.wheel(0, -distance);
    await settle(page);
    const up = page.getByRole('button', { name: 'Go to previous question' });
    await expect(up).toBeVisible();
    const question = viewport.getByText('Explain the result', { exact: true });
    await expect(question).not.toBeInViewport();
    const samples = viewport.evaluate(async (el) => {
      const marker = [...el.querySelectorAll('p')].find((p) => {
        const y =
          p.getBoundingClientRect().top - el.getBoundingClientRect().top;
        return p.textContent.startsWith('Reading marker') && y > 60 && y < 230;
      })?.textContent;
      if (!marker) throw new Error('No visible marker');
      const frames = [];
      el.dataset.sampling = 'true';
      const start = performance.now();
      while (performance.now() - start < 2200) {
        const p = [...el.querySelectorAll('p')].find(
          (p) => p.textContent === marker,
        );
        frames.push({
          t: Math.round(performance.now() - start),
          y: p?.getBoundingClientRect().top ?? null,
          id: p?.closest<HTMLElement>('[data-chat-message-id]')?.dataset
            .chatMessageId,
          gap: el.scrollHeight - el.clientHeight - el.scrollTop,
          up: !!document.querySelector(
            '[aria-label="Go to previous question"]',
          ),
          loading: !!el.querySelector('[data-chat-loading-indicator]'),
        });
        await new Promise(requestAnimationFrame);
      }
      return frames;
    });
    await expect(viewport).toHaveAttribute('data-sampling', 'true');
    await press('Append');
    await expect(viewport.getByText(/^Reading marker 111:/)).toBeVisible();
    await page.waitForTimeout(250);
    await press('Finish');
    const frames = await samples;
    await info.attach('frames', {
      body: JSON.stringify(frames),
      contentType: 'application/json',
    });
    const baseline = frames[0]?.y;
    if (typeof baseline !== 'number') throw new Error('Missing baseline');
    const drift = Math.max(
      ...frames.map((f) => (f.y === null ? 0 : Math.abs(f.y - baseline))),
    );
    expect(frames[0]?.id).toBe(
      scenario.endsWith('stable') ? 'saved:1' : 'live:1',
    );
    expect(requests).toBe(scenario === 'stop' ? 1 : 2);
    expect(frames.at(-1)?.id).toBe(scenario === 'stop' ? 'live:1' : 'saved:1');
    expect.soft(frames.every((f) => f.y !== null && f.gap > 50)).toBe(true);
    expect.soft(drift).toBeLessThanOrEqual(1);
    expect.soft(frames.filter((f) => !f.up && !f.loading)).toHaveLength(0);
    await expect(up).toBeVisible();
    await expect(question).not.toBeInViewport();
    await up.click();
    await settle(page);
    const target = await anchor(page);
    expect(target.id).toBe(scenario === 'stop' ? 'live:0' : 'saved:0');
    expect(Math.abs(target.offset)).toBeLessThanOrEqual(1);
    await expect(question).toBeInViewport();
    await up.click();
    await expect.poll(async () => (await anchor(page)).id).toBe('prior:0');
  });
}

test('the final question clears the navigation button at maximum scroll', async ({
  page,
}) => {
  await page.setViewportSize({ width: 420, height: 350 });
  await page.route('**/api/agent/history/*/page?*', (route) =>
    route.fulfill({
      json: {
        threadId: 'chat-performance-thread',
        hasMore: false,
        turns: [
          {
            id: 'last',
            messages: [
              {
                role: 'user',
                content:
                  'A long question across the panel\n'.repeat(40) +
                  'The final line across the panel',
              },
            ],
          },
        ],
      },
    }),
  );
  await page.goto('/playground/chat-performance?mode=history');
  const bubble = scroll(page).locator('[data-chat-user-bubble]');
  await expect(bubble).toBeVisible();
  await go(page, 1);
  const up = page.getByRole('button', { name: 'Go to previous question' });
  await expect(up).toBeVisible();
  const bottom = await bubble.evaluate(
    (el) => el.getBoundingClientRect().bottom,
  );
  expect(bottom).toBeLessThanOrEqual(
    await up.evaluate((el) => el.getBoundingClientRect().top),
  );
});

test('cached history refresh preserves navigation without announcing unchanged output', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 350 });
  const network = { delayMs: 0, total: 3 };
  const requests = await mockHistory(page, network);
  await page.goto(
    '/playground/chat-performance?mode=history&completion=refresh',
  );
  const up = page.getByRole('button', { name: 'Go to previous question' });
  const down = page.getByRole('button', { name: 'Back to bottom' });
  await expect(up).toBeVisible();
  await up.click();
  await settle(page);
  await up.click();
  await settle(page);
  await expect(up).toBeVisible();
  await expect(down).toBeVisible();
  network.delayMs = 900;
  await page.getByRole('button', { name: 'Refresh history' }).click();
  await expect(scroll(page)).toHaveAttribute(
    'data-chat-history-loading',
    'true',
  );
  await expect(down).toBeVisible();
  expect.soft(await up.isVisible()).toBe(true);
  await expect(scroll(page)).not.toHaveAttribute(
    'data-chat-history-loading',
    'true',
  );
  await settle(page);
  await expect(up).toBeVisible();
  expect(requests).toEqual(['latest', 'latest']);
  expect(
    await page.getByRole('button', { name: 'New message' }).isVisible(),
  ).toBe(false);
});

test('completion probe older history prepend', async ({ page }) => {
  const requests = await mockHistory(page, { delayMs: 250 });
  await page.goto('/playground/chat-performance?mode=history');
  const viewport = scroll(page);
  const fixture = page.locator('[data-chat-history-fixture]');
  const up = page.getByRole('button', { name: 'Go to previous question' });
  await expect(up).toBeVisible();
  await viewport.evaluate((el) => {
    el.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -1 }));
    el.scrollTop = 100;
  });
  await expect(fixture).toHaveAttribute('data-pages', '2');
  await settle(page);
  await expect(viewport.locator('[data-chat-loading-indicator]')).toHaveCount(
    0,
  );
  expect(requests).toHaveLength(2);
  await expect(up).toBeVisible();
});

test('navigate loaded questions from the bottom and return to latest', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 350 });
  const requests = await mockHistory(page, { total: 3 });
  await page.goto('/playground/chat-performance?mode=history');
  const up = page.getByRole('button', { name: 'Go to previous question' });
  const down = page.getByRole('button', { name: 'Back to bottom' });
  await expect(up).toBeVisible();
  await expect(down).toBeHidden();
  for (const turn of [2, 1, 0]) {
    await up.click();
    await expect
      .poll(async () => {
        const row = await anchor(page);
        return row.id === `turn-${turn}:0` && Math.abs(row.offset) <= 1;
      })
      .toBe(true);
    if (turn === 1) {
      await expect(down).toBeVisible();
      const [left, right] = await Promise.all([
        up.boundingBox(),
        down.boundingBox(),
      ]);
      if (!left || !right) throw new Error('Missing navigation buttons');
      expect(left.y).toBeCloseTo(right.y, 0);
      expect(left.x + left.width).toBeLessThan(right.x);
    }
  }
  await expect(up).toBeHidden();
  await down.click();
  await expect(down).toBeHidden();
  await expect(up).toBeVisible();
  expect(requests).toEqual(['latest']);
});

for (const width of [1280, 390]) {
  test(`fills short history without a scroll gesture at ${width}px`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height: 1000 });
    const requests = await mockHistory(page, { short: true, delayMs: 200 });
    await page.goto('/playground/chat-performance?mode=history');
    await expect.poll(() => requests.length).toBeGreaterThan(1);
    await expect
      .poll(() =>
        scroll(page).evaluate(
          (element) => element.scrollHeight - element.clientHeight,
        ),
      )
      .toBeGreaterThan(1);
    await settle(page);
    await expect
      .poll(() =>
        scroll(page).evaluate(
          (element) =>
            element.scrollHeight - element.clientHeight - element.scrollTop,
        ),
      )
      .toBeLessThanOrEqual(2);
    const count = requests.length;
    await page.waitForTimeout(600);
    expect(requests).toHaveLength(count);
    expect(new Set(requests).size).toBe(count);
    await page.screenshot({
      path: info.outputPath('short-history-filled.png'),
    });
  });
}

test('resumes short-history filling after releasing a held pointer', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  const requests = await mockHistory(page, { short: true });
  await page.goto('/playground/chat-performance?mode=history');
  await scroll(page).locator('[data-chat-message-id]').first().waitFor();
  const bounds = await scroll(page).boundingBox();
  if (!bounds) throw new Error('Missing history viewport');
  await page.mouse.move(bounds.x + 5, bounds.y + bounds.height - 20);
  await page.mouse.down();
  await page.waitForTimeout(1000);
  await page.mouse.up();
  await expect
    .poll(() =>
      scroll(page).evaluate(
        (element) => element.scrollHeight - element.clientHeight,
      ),
    )
    .toBeGreaterThan(1);
  await settle(page);
  expect(new Set(requests).size).toBe(requests.length);
});

test('resumes filling when a larger viewport no longer overflows', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 600 });
  const requests = await mockHistory(page, { short: true });
  await page.goto('/playground/chat-performance?mode=history');
  await expect
    .poll(() =>
      scroll(page).evaluate(
        (element) => element.scrollHeight - element.clientHeight,
      ),
    )
    .toBeGreaterThan(1);
  await settle(page);
  const count = requests.length;
  await page.setViewportSize({ width: 1280, height: 1800 });
  await expect.poll(() => requests.length).toBeGreaterThan(count);
  await expect
    .poll(() =>
      scroll(page).evaluate(
        (element) => element.scrollHeight - element.clientHeight,
      ),
    )
    .toBeGreaterThan(1);
  await settle(page);
  expect(new Set(requests).size).toBe(requests.length);
});

test('user input during automatic fill keeps the original reading row visible', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await mockHistory(page, { short: true, delayMs: 500 });
  await page.goto('/playground/chat-performance?mode=history');
  await expect(page.getByRole('status')).toContainText('Loading earlier');
  const saved = await anchor(page);
  await scroll(page).dispatchEvent('wheel', { deltaY: -10 });
  await expect
    .poll(() =>
      scroll(page).evaluate(
        (element) => element.scrollHeight - element.clientHeight,
      ),
    )
    .toBeGreaterThan(1);
  await expect(page.getByRole('status')).toHaveCount(0);
  await settle(page);
  // An underfilled transcript cannot retain a top offset beyond its maximum scroll.
  await expect(
    scroll(page).locator(`[data-chat-message-id="${saved.id}"]`),
  ).toBeInViewport();
});

test('stops filling when history is exhausted, including after viewport growth', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 1400 });
  const requests = await mockHistory(page, { short: true, total: 4 });
  await page.goto('/playground/chat-performance?mode=history');
  await expect.poll(() => requests.length).toBe(2);
  await expect(scroll(page)).not.toHaveAttribute('data-chat-has-older', 'true');
  await page.setViewportSize({ width: 1280, height: 1600 });
  await settle(page);
  expect(requests).toHaveLength(2);
});

test('pauses automatic fill on failure and resumes only after retry', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1280, height: 1400 });
  const requests = await mockHistory(page, {
    short: true,
    nextOlder: true,
    total: 4,
  });
  await page.goto('/playground/chat-performance?mode=history');
  const error = page.getByRole('alert');
  await expect(error).toContainText('History temporarily unavailable');
  await page.waitForTimeout(600);
  expect(requests).toHaveLength(2);
  await page.screenshot({ path: info.outputPath('short-history-retry.png') });
  await error.getByRole('button', { name: 'Retry' }).click();
  await expect(error).toHaveCount(0);
  await expect(scroll(page)).not.toHaveAttribute('data-chat-has-older', 'true');
  expect(requests).toHaveLength(3);
});

test('automatically pages, evicts bodies and refetches using retained cursors', async ({
  page,
}) => {
  const requests = await mockHistory(page);
  await page.goto('/playground/chat-performance?mode=history');
  const fixture = page.locator('[data-chat-history-fixture]');
  await expect(fixture).toHaveAttribute('data-pages', '1');
  await settle(page);
  await expect(fixture).toHaveAttribute('data-pages', '1');
  expect(requests).toHaveLength(1);
  for (let count = 2; count <= 9; count++) {
    await go(page, 0);
    await expect
      .poll(async () => Number(await fixture.getAttribute('data-pages')))
      .toBeGreaterThanOrEqual(count);
  }
  await settle(page);
  expect(
    Number(await fixture.getAttribute('data-loaded-pages')),
  ).toBeLessThanOrEqual(5);
  expect(Number(await fixture.getAttribute('data-cached'))).toBeLessThanOrEqual(
    30,
  );
  const beforeCount = requests.length;
  await go(page, 0.6);
  await expect.poll(() => requests.length).toBeGreaterThan(beforeCount);
  expect(new Set(requests).size).toBeLessThan(requests.length);
  await expect(scroll(page).locator('[aria-busy=true]')).toHaveCount(0);
});

for (const width of [1280, 390]) {
  test(`slow evicted-page refill stays behind loading at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    const network = { delayMs: 0 };
    await mockHistory(page, network);
    await page.goto('/playground/chat-performance?mode=history');
    const fixture = page.locator('[data-chat-history-fixture]');
    await expect(fixture).toHaveAttribute('data-pages', '1');
    await settle(page);
    await scroll(page).evaluate((element) =>
      element.dispatchEvent(new Event('chat-find-open')),
    );
    await expect(scroll(page).locator('[data-chat-message-id]')).toHaveCount(
      120,
    );
    await scroll(page).evaluate((element) =>
      element.dispatchEvent(new Event('chat-find-close')),
    );
    await settle(page);
    network.delayMs = 800;
    await scroll(page).evaluate(async (element) => {
      element.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          clientX: element.getBoundingClientRect().right - 1,
        }),
      );
      for (let step = 0; step < 24; step++) {
        element.scrollTop =
          (element.scrollHeight - element.clientHeight) * (0.8 - step * 0.015);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      window.dispatchEvent(new PointerEvent('pointerup'));
    });
    const loading = page.locator('[data-chat-scroll-loading]');
    await expect(loading).toBeVisible();
    await page.waitForTimeout(300);
    await expect(loading).toBeVisible();
    await expect(scroll(page).locator('[data-loading-spinner]')).toHaveCount(1);
    const scrollbar = await scroll(page).evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      const trackHeight = element.clientHeight - 16;
      const thumbHeight = Math.max(
        24,
        (trackHeight * element.clientHeight) / element.scrollHeight,
      );
      const overlay = document
        .querySelector('[data-chat-scroll-loading]')
        ?.getBoundingClientRect();
      return {
        gutter: element.offsetWidth - element.clientWidth,
        contentRight: bounds.left + element.clientLeft + element.clientWidth,
        overlayRight: overlay?.right,
        overlayTop: overlay?.top,
        viewportTop: bounds.top + element.clientTop,
        overlayHeight: overlay?.height,
        viewportHeight: element.clientHeight,
        thumbColor: getComputedStyle(element, '::-webkit-scrollbar-thumb')
          .backgroundColor,
        scrollTop: element.scrollTop,
        thumbX: bounds.right - 4,
        thumbY:
          bounds.top +
          8 +
          ((trackHeight - thumbHeight) * element.scrollTop) /
            (element.scrollHeight - element.clientHeight) +
          thumbHeight / 2,
      };
    });
    expect(scrollbar.gutter).toBeGreaterThan(0);
    expect(scrollbar.overlayRight).toBeLessThanOrEqual(scrollbar.contentRight);
    expect(scrollbar.overlayTop).toBeCloseTo(scrollbar.viewportTop, 0);
    expect(scrollbar.overlayHeight).toBe(scrollbar.viewportHeight);
    expect(scrollbar.thumbColor).not.toBe('rgba(0, 0, 0, 0)');
    await page.screenshot({
      path: `test-results/chat-activation/scroll-loading-${width}.png`,
    });
    await page.mouse.move(scrollbar.thumbX, scrollbar.thumbY);
    await page.mouse.down();
    await page.mouse.move(scrollbar.thumbX, scrollbar.thumbY + 60, {
      steps: 5,
    });
    await expect
      .poll(() => scroll(page).evaluate((element) => element.scrollTop))
      .toBeGreaterThan(scrollbar.scrollTop + 100);
    await page.mouse.up();
    await expect(loading).toHaveCount(0);
    await expect(scroll(page).locator('[aria-busy=true]')).toHaveCount(0);
    const saved = await anchor(page);
    await settle(page);
    expect(await drift(page, saved)).toBeLessThanOrEqual(2);
    expect(
      Number(await fixture.getAttribute('data-loaded-pages')),
    ).toBeLessThanOrEqual(5);
  });
}

test('source-addressed search traverses history with bounded residency', async ({
  page,
}) => {
  await mockHistory(page);
  await page.goto('/playground/chat-performance?mode=history');
  const fixture = page.locator('[data-chat-history-fixture]');
  await expect(fixture).toHaveAttribute('data-pages', '1');
  await settle(page);
  await scroll(page).evaluate(async (element, text) => {
    const bytes = new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)),
    );
    const hash = [...bytes]
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');
    element.dispatchEvent(
      new CustomEvent('chat-reveal-search', {
        cancelable: true,
        detail: { source: { hash, offset: 3, length: 9 } },
      }),
    );
  }, historyAnswer(12));
  await expect(
    scroll(page).locator('[data-chat-message-id="turn-12:1"] h2'),
  ).toBeVisible();
  await scroll(page).evaluate((element) =>
    element.dispatchEvent(new Event('chat-search-finished')),
  );
  await settle(page);
  expect(
    Number(await fixture.getAttribute('data-loaded-pages')),
  ).toBeLessThanOrEqual(5);
  expect(
    await scroll(page).locator('[data-chat-message-id]').count(),
  ).toBeLessThan(30);
});

test('history failure waits for retry and prepend preserves the reading anchor', async ({
  page,
}) => {
  const requests = await mockHistory(page, { nextOlder: true });
  await page.goto('/playground/chat-performance?mode=history');
  await expect(page.locator('[data-chat-history-fixture]')).toHaveAttribute(
    'data-pages',
    '1',
  );
  await settle(page);
  await go(page, 0);
  await expect(page.getByRole('alert')).toContainText(
    'Failed to load earlier turns',
  );
  const saved = await anchor(page);
  const count = requests.length;
  await settle(page);
  expect(requests).toHaveLength(count);
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(page.locator('[data-chat-history-fixture]')).toHaveAttribute(
    'data-pages',
    '2',
  );
  await settle(page);
  expect(await drift(page, saved)).toBeLessThanOrEqual(2);
});

test('explicit local Find releases its full transcript when closed', async ({
  page,
}) => {
  await mockHistory(page);
  await page.goto('/playground/chat-performance?mode=history');
  const fixture = page.locator('[data-chat-history-fixture]');
  await expect(fixture).toHaveAttribute('data-pages', '1');
  await settle(page);
  await scroll(page).evaluate((element) =>
    element.dispatchEvent(new Event('chat-find-open')),
  );
  await expect(scroll(page).locator('[data-chat-message-id]')).toHaveCount(120);
  await scroll(page).evaluate((element) =>
    element.dispatchEvent(new Event('chat-find-close')),
  );
  await settle(page);
  expect(
    Number(await fixture.getAttribute('data-loaded-pages')),
  ).toBeLessThanOrEqual(5);
  expect(
    await scroll(page).locator('[data-chat-message-id]').count(),
  ).toBeLessThan(30);
});
