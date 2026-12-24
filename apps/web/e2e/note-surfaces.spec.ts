// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { expect, test } from '@playwright/test';

import { openNewCanvas, personEdits } from './helpers';

test('Notes share a weaker accent surface across zoom inside and outside Frames', async ({
  page,
}) => {
  await openNewCanvas(page);
  await page.keyboard.press('Escape');
  const canvasId = page.url().split('/canvas/')[1]?.split(/[?#]/)[0];
  const content =
    '# Neutral Note\n\n' + 'Readable document content.\n\n'.repeat(30);
  const response = await page.request.post(`/api/canvas/${canvasId}/execute`, {
    data: {
      edits: personEdits([
        {
          type: 'CREATE_NODES',
          nodes: [
            {
              id: 'node-surface-frame',
              nodeType: 'frame',
              data: { label: 'Tinted Frame', style: { accent: 'teal' } },
              position: { x: 100, y: 100 },
              size: { width: 520, height: 420 },
            },
            {
              id: 'node-surface-child',
              nodeType: 'note',
              parentId: 'node-surface-frame',
              data: {
                label: 'Accent Note',
                content,
                style: { accent: 'teal' },
              },
              position: { x: 40, y: 100 },
              size: { width: 360, height: 220 },
            },
            {
              id: 'node-surface-free',
              nodeType: 'note',
              data: {
                label: 'Unaccented Note',
                content,
                style: { accent: null },
              },
              position: { x: 680, y: 100 },
              size: { width: 360, height: 220 },
            },
            {
              id: 'node-surface-free-accent',
              nodeType: 'note',
              data: {
                label: 'Free accent Note',
                content,
                style: { accent: 'teal' },
              },
              position: { x: 680, y: 400 },
              size: { width: 360, height: 220 },
            },
          ],
        },
      ]),
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
  const notes = page.locator('.react-flow__node-note');
  await expect(notes.locator('.ProseMirror')).toHaveCount(3);
  await expect(notes.locator('[data-note-truncation-fade]')).toHaveCount(3);

  for (const percent of [100, 50]) {
    if (percent !== 100) {
      await page
        .getByRole('button', { name: /Canvas zoom .*Open zoom menu/ })
        .click();
      const zoom = page.locator('input[name="canvasZoom"]');
      await zoom.fill(String(percent));
      await zoom.press('Enter');
    }
    await expect(notes.locator('.semantic-lod-node').first()).toHaveAttribute(
      'data-lod',
      'full',
    );
    for (const dark of [false, true]) {
      await page.evaluate(
        (value) => document.documentElement.classList.toggle('dark', value),
        dark,
      );
      // NodeWrapper transitions colors; wait for all shells to reach their tint.
      await expect
        .poll(() =>
          notes.evaluateAll((elements) =>
            elements.every((node) => {
              const shell =
                node.querySelector<HTMLElement>('.semantic-lod-node');
              if (!shell || !node.querySelector('.ProseMirror')) return false;
              const probe = document.createElement('span');
              probe.style.backgroundColor = 'var(--note-surface-background)';
              shell.append(probe);
              const matches =
                getComputedStyle(shell).backgroundColor ===
                getComputedStyle(probe).backgroundColor;
              probe.remove();
              return matches;
            }),
          ),
        )
        .toBe(true);
      const results = await notes.evaluateAll((elements) =>
        elements.map((node) => {
          const shell = node.querySelector<HTMLElement>('.semantic-lod-node');
          const reader = node.querySelector<HTMLElement>('.ProseMirror');
          const host = node.querySelector<HTMLElement>(
            '[data-note-content-host]',
          );
          const fade = node.querySelector<HTMLElement>(
            '[data-note-truncation-fade]',
          );
          const title = reader?.querySelector('h1');
          const frame = document.querySelector(
            '[data-id="node-surface-frame"] .semantic-lod-node',
          );
          if (!shell || !reader || !title || !host || !fade || !frame)
            throw new Error('Missing production Note surfaces');
          const style = getComputedStyle(shell);
          const probe = document.createElement('span');
          probe.style.backgroundColor = 'var(--note-surface-background)';
          probe.style.color = 'var(--fg-default)';
          shell.append(probe);
          const token = getComputedStyle(probe);
          const result = {
            id: node.getAttribute('data-id'),
            surface: style.backgroundColor,
            expectedSurface: token.backgroundColor,
            readerBackground: getComputedStyle(reader).backgroundColor,
            titleColor: getComputedStyle(title).color,
            expectedColor: token.color,
            hostBackground: getComputedStyle(host).backgroundColor,
            frameBackground: getComputedStyle(frame).backgroundColor,
            fade: getComputedStyle(fade).backgroundImage,
            outline: shell
              .querySelector('[data-card-outline] rect')
              ?.getAttribute('stroke'),
            borderWidth: style.borderWidth,
            width: shell.offsetWidth,
            height: shell.offsetHeight,
          };
          probe.remove();
          return result;
        }),
      );
      for (const result of results) {
        expect(result.surface).toBe(result.expectedSurface);
        expect(result.surface).not.toBe(result.frameBackground);
        expect(result.readerBackground).toBe('rgba(0, 0, 0, 0)');
        expect(result.titleColor).toBe(result.expectedColor);
        expect(result.hostBackground).toBe('rgba(0, 0, 0, 0)');
        expect(result.fade).toContain(result.surface);
        expect(result.borderWidth).toBe('1px');
        expect(result.width).toBe(360);
        expect(result.height).toBe(220);
      }
      const child = results.find(
        (result) => result.id === 'node-surface-child',
      );
      const neutral = results.find(
        (result) => result.id === 'node-surface-free',
      );
      const free = results.find(
        (result) => result.id === 'node-surface-free-accent',
      );
      if (!child || !neutral || !free) throw new Error('Missing Note fixtures');
      expect(child.surface).toBe(free.surface);
      expect(child.surface).not.toBe(neutral.surface);
      expect(child.outline).toBeUndefined();
      expect(free.outline).toBeUndefined();
      expect(neutral.outline).toBe('var(--edge-default)');
    }
  }
});
