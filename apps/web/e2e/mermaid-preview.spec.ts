// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { expect, test, type Page } from '@playwright/test';

import type * as MessageModule from '../src/components/Messages/AIMessage';
import type * as MilkdownModule from '../src/components/Milkdown/createMilkdown';
import type * as NoteHostModule from '../src/components/Nodes/note/noteContentHost';
import type * as MeasureModule from '../src/components/Nodes/shared/height/measure/offscreenMeasurer';
import type * as SessionModule from '../src/hooks/useChatSession';
import type * as ToolModule from '../src/store/toolStore';
import type * as ReactModule from 'react';
import type * as ReactDOMModule from 'react-dom/client';

declare global {
  interface Window {
    mermaidFixture: {
      renderChat(content: string, streaming: boolean): void;
      renderNote(content: string, canvas?: boolean): Promise<void>;
      updateNote(content: string): void;
      noteMarkdown(): string;
      measure(
        content: string,
      ): ReturnType<typeof MeasureModule.measureNoteHeightOffscreen>;
      visibleHeight(): number;
    };
  }
}

const source = 'flowchart LR\n  A["开始"] --> B["完成"]';
const markdown = (body = source) =>
  `Before.\n\n\`\`\`mermaid\n${body}\n\`\`\`\n\nAfter.`;

async function mount(
  page: Page,
  theme = 'light',
  input: 'mouse' | 'finger' = 'mouse',
) {
  await page.addInitScript(() => performance.setResourceTimingBufferSize(2000));
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    (route) =>
      route.fulfill({
        status: 503,
        body: 'Isolated renderer fixture: no backend',
      }),
  );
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
    async ({ theme, input }) => {
      const loaded = (suffix: string) => {
        const resource = performance
          .getEntriesByType('resource')
          .find((entry) => new URL(entry.name).pathname.endsWith(suffix));
        if (!resource) throw new Error(`Missing loaded module: ${suffix}`);
        return resource.name;
      };
      const milkdownPath = '/src/components/Milkdown/createMilkdown.ts';
      const measurePath =
        '/src/components/Nodes/shared/height/measure/offscreenMeasurer.ts';
      const noteHostPath = '/src/components/Nodes/note/noteContentHost.ts';
      const [
        { default: React },
        { default: ReactDOM },
        { AIMessage },
        { ChatSessionProvider },
        { useToolStore },
        { createMilkdown },
        { measureNoteHeightOffscreen },
        noteHost,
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
        import(loaded('/useChatSession.ts')) as Promise<typeof SessionModule>,
        import(loaded('/store/toolStore.ts')) as Promise<typeof ToolModule>,
        import(milkdownPath) as Promise<typeof MilkdownModule>,
        import(measurePath) as Promise<typeof MeasureModule>,
        import(noteHostPath) as Promise<typeof NoteHostModule>,
      ]);
      const original = document.querySelector<HTMLElement>(
        '[data-chat-performance-fixture]',
      );
      if (!original) throw new Error('Missing original fixture');
      original.style.display = 'none';
      document.documentElement.classList.toggle('dark', theme === 'dark');
      useToolStore.setState({ inputModePreference: input });
      const fixture = document.createElement('main');
      fixture.id = 'mermaid-fixture';
      fixture.className = 'bg-surface text-fg-default';
      Object.assign(fixture.style, {
        position: 'fixed',
        top: '16px',
        left: '16px',
        width: '640px',
        maxWidth: 'calc(100vw - 32px)',
        maxHeight: 'calc(100vh - 32px)',
        overflowY: 'auto',
      });
      const chat = document.createElement('div');
      const note = document.createElement('div');
      note.id = 'mermaid-note';
      fixture.append(chat, note);
      document.body.append(fixture);
      const root = ReactDOM.createRoot(chat);
      let editor: MilkdownModule.MilkdownInstance | undefined;
      window.mermaidFixture = {
        renderChat(content, streaming) {
          chat.hidden = false;
          note.hidden = true;
          root.render(
            React.createElement(
              ChatSessionProvider,
              {
                value: {
                  threadId: 'mermaid-test',
                  canvasId: 'mermaid-canvas',
                  ownerCanvasId: 'mermaid-canvas',
                  conversationView: null,
                },
              },
              React.createElement(AIMessage, {
                messageId: 'mermaid-answer',
                segments: [{ kind: 'text', text: content }],
                isStreaming: streaming,
              }),
            ),
          );
        },
        async renderNote(content, canvas = false) {
          chat.hidden = true;
          note.hidden = false;
          await editor?.destroy();
          note.className = canvas ? noteHost.NOTE_CONTENT_HOST_CLASS : '';
          note.removeAttribute('style');
          if (canvas) {
            Object.assign(note.style, noteHost.NOTE_CONTENT_HOST_STYLE);
            for (const [key, value] of Object.entries(
              noteHost.NOTE_CONTENT_HOST_STYLE,
            )) {
              if (key.startsWith('--'))
                note.style.setProperty(key, String(value));
            }
            note.style.width = '400px';
          }
          editor = await createMilkdown({
            root: note,
            initialMarkdown: content,
            editable: !canvas,
            mermaidMode: canvas ? 'render-only' : 'interactive',
            toolbarMode: 'none',
          });
        },
        updateNote(content) {
          if (!editor) throw new Error('Note is not mounted');
          editor.setMarkdown(content);
        },
        noteMarkdown() {
          if (!editor) throw new Error('Note is not mounted');
          return editor.getMarkdown();
        },
        measure: (content) =>
          measureNoteHeightOffscreen({ markdown: content, contentWidth: 400 }),
        visibleHeight: () => noteHost.readNoteIntrinsicHeight(note),
      };
    },
    { theme, input },
  );
}

for (const theme of ['light', 'dark']) {
  for (const input of ['mouse', 'finger'] as const) {
    test.describe(`${theme} ${input}`, () => {
      test.use({ hasTouch: input === 'finger' });
      test('defers Chat diagrams until completion and keeps source read-only', async ({
        page,
      }) => {
        await mount(page, theme, input);
        const host = page.locator('#mermaid-fixture');
        const engineRequests: string[] = [];
        page.on('request', (request) => {
          if (/\/(mermaid\.js|mermaid\/dist\/)/.test(request.url()))
            engineRequests.push(request.url());
        });
        await page.evaluate(() =>
          window.mermaidFixture.renderChat('```mer', true),
        );
        await expect(host.locator('.cm-content')).toBeVisible();
        await expect(host.locator('.huabu-mermaid-block')).toHaveCount(0);
        await page.evaluate(() =>
          window.mermaidFixture.renderChat('```mermaid', true),
        );
        await expect(host.locator('.huabu-mermaid-block')).toHaveCount(1);
        await page.evaluate(
          (content) => window.mermaidFixture.renderChat(content, true),
          markdown(),
        );
        await expect(host.locator('.cm-content')).toBeVisible();
        expect(engineRequests).toEqual([]);
        await expect(host.locator('.huabu-mermaid-diagram img')).toHaveCount(0);
        await page.evaluate(
          (content) => window.mermaidFixture.renderChat(content, false),
          markdown(),
        );
        const diagram = host.locator('.huabu-mermaid-diagram img');
        await expect(diagram).toBeVisible();
        expect(engineRequests.length).toBeGreaterThan(0);
        expect(
          await diagram.evaluate(
            (image: HTMLImageElement) => image.naturalWidth,
          ),
        ).toBeGreaterThan(0);
        await host
          .getByRole('button', { name: 'Show source', exact: true })
          .focus();
        await page.keyboard.press('Enter');
        const code = host.locator('.cm-content');
        await expect(code).toBeVisible();
        await expect(code.locator('.cm-line')).toHaveText(source.split('\n'));
        await code.click();
        await page.keyboard.type('must not edit');
        await expect(code.locator('.cm-line')).toHaveText(source.split('\n'));
        await host.getByRole('button', { name: 'Copy', exact: true }).click();
        await expect
          .poll(() => page.evaluate(() => navigator.clipboard.readText()))
          .toBe(source);
        await host
          .getByRole('button', { name: 'Show diagram', exact: true })
          .click();
        await expect(diagram).toBeVisible();
        await page.setViewportSize({ width: 390, height: 844 });
        expect(
          await host.evaluate(
            (element) => element.scrollWidth - element.clientWidth,
          ),
        ).toBeLessThanOrEqual(1);
      });
    });
  }
}

test('Note edits render only after switching back, and failures preserve source', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await mount(page);
  const host = page.locator('#mermaid-note');
  await page.evaluate(
    (content) => window.mermaidFixture.renderNote(content),
    markdown(),
  );
  await expect(host.locator('.huabu-mermaid-diagram img')).toBeVisible();
  await host.getByRole('button', { name: 'Show source', exact: true }).click();
  const updated = 'sequenceDiagram\nAlice->>Bob: Hello';
  await host.locator('.cm-content').fill(updated);
  await expect
    .poll(() => page.evaluate(() => window.mermaidFixture.noteMarkdown()))
    .toContain(updated);
  await expect(host.locator('.huabu-mermaid-diagram')).toBeHidden();
  await expect(host.locator('[data-mermaid-pending]')).toHaveCount(0);
  await host.getByRole('button', { name: 'Show diagram', exact: true }).click();
  await expect(host.locator('.huabu-mermaid-diagram img')).toBeVisible();
  await page.evaluate(
    (content) => window.mermaidFixture.renderNote(content),
    markdown('not a diagram'),
  );
  await expect(host.getByRole('status')).toHaveText(
    'Diagram unavailable. Source is shown.',
  );
  await expect(host.locator('.cm-content')).toHaveText('not a diagram');
  await expect(host.locator('[data-mermaid-pending]')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('offscreen height matches the mounted Note and theme changes redraw the image', async ({
  page,
}) => {
  await mount(page);
  await page.evaluate(
    (content) => window.mermaidFixture.renderNote(content, true),
    markdown(),
  );
  const image = page.locator('#mermaid-note .huabu-mermaid-diagram img');
  await expect(image).toBeVisible();
  const measured = await page.evaluate(
    (content) => window.mermaidFixture.measure(content),
    markdown(),
  );
  expect(measured.provisional).toBe(false);
  expect(
    Math.abs(
      measured.height -
        (await page.evaluate(() => window.mermaidFixture.visibleHeight())),
    ),
  ).toBeLessThanOrEqual(1);
  const previous = await image.getAttribute('src');
  await page.evaluate(() => document.documentElement.classList.add('dark'));
  await expect
    .poll(async () => (await image.getAttribute('src')) !== previous)
    .toBe(true);
  const foreground = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Missing canvas context');
    context.fillStyle = getComputedStyle(document.documentElement)
      .getPropertyValue('--fg-default')
      .trim();
    context.fillRect(0, 0, 1, 1);
    return `#${[...context.getImageData(0, 0, 1, 1).data]
      .slice(0, 3)
      .map((channel) => channel.toString(16).padStart(2, '0'))
      .join('')}`;
  });
  expect(decodeURIComponent((await image.getAttribute('src')) ?? '')).toContain(
    foreground,
  );
  await expect(
    page.locator('#mermaid-note .huabu-mermaid-controls'),
  ).toBeHidden();
});

test('offscreen measurement resets a failed diagram before the next Note', async ({
  page,
}) => {
  await mount(page);
  const invalid = await page.evaluate(
    (content) => window.mermaidFixture.measure(content),
    markdown('not a diagram'),
  );
  expect(invalid.provisional).toBe(false);
  await page.evaluate(
    (content) => window.mermaidFixture.renderNote(content, true),
    markdown(),
  );
  await expect(
    page.locator('#mermaid-note .huabu-mermaid-diagram img'),
  ).toBeVisible();
  for (const content of [markdown(), markdown()]) {
    const measured = await page.evaluate(
      (body) => window.mermaidFixture.measure(body),
      content,
    );
    expect(measured.provisional).toBe(false);
    expect(
      Math.abs(
        measured.height -
          (await page.evaluate(() => window.mermaidFixture.visibleHeight())),
      ),
    ).toBeLessThanOrEqual(1);
    await expect(
      page.locator('[data-huabu-height-measurer] .huabu-mermaid-diagram img'),
    ).toHaveCount(1);
  }
  await expect(page.locator('[data-mermaid-pending]')).toHaveCount(0);
});

test('a mounted render-only Note recovers when saved Mermaid source is corrected', async ({
  page,
}) => {
  await mount(page);
  await page.evaluate(
    (content) => window.mermaidFixture.renderNote(content, true),
    markdown('not a diagram'),
  );
  const host = page.locator('#mermaid-note');
  await expect(host.getByRole('status')).toHaveText(
    'Diagram unavailable. Source is shown.',
  );
  await expect(host.locator('.huabu-mermaid-controls')).toBeHidden();
  await page.evaluate(
    (content) => window.mermaidFixture.updateNote(content),
    markdown(),
  );
  await expect(host.locator('.huabu-mermaid-diagram img')).toBeVisible();
  await expect(host.locator('.huabu-mermaid-source')).toBeHidden();
  await expect(host.locator('[data-mermaid-pending]')).toHaveCount(0);
});

test('diagram directives cannot enable HTML labels or executable links', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await mount(page);
  const unsafe = `%%{init: {"securityLevel":"loose","htmlLabels":true}}%%
flowchart LR
A["<img src=x onerror=alert(1)>"] --> B
click A "javascript:alert(1)"`;
  await page.evaluate(
    (content) => window.mermaidFixture.renderNote(content),
    markdown(unsafe),
  );
  const image = page.locator('#mermaid-note .huabu-mermaid-diagram img');
  await expect(image).toBeVisible();
  const svg = decodeURIComponent(
    ((await image.getAttribute('src')) ?? '').split(',')[1] ?? '',
  );
  expect(svg).not.toMatch(/<(?:script|foreignObject|img)\b/i);
  await expect(page.locator('body > [id^="dhuabu-mermaid-"]')).toHaveCount(0);
  expect(errors).toEqual([]);
});
