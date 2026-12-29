// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { expect, test } from '@playwright/test';

import {
  expectSelectionToolbarOutsideSelection,
  openNewCanvas,
  personEdits,
} from './helpers';

import type * as PreviewActions from '../src/store/previewWorkspace/actions';
import type { ArtifactUploadResponse } from '@huabu/shared';

test.use({ hasTouch: true });

function textPdf(height = 792) {
  const stream = `BT /F1 18 Tf 40 ${height - 92} Td (Touch PDF selection line) Tj 0 -30 Td (Second selectable line) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 ${height}] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = pdf.length;
  pdf += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) {
    pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  }
  return `${pdf}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

test('Chat touch selection leaves contextmenu unimpeded, docks above composer, and docks comment form above soft keyboard', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/playground/chat-performance?messages=2');

  const passage = page.locator('.ProseMirror p').first();
  await passage.scrollIntoViewIfNeeded();
  await passage.tap();

  const contextMenuAllowed = await passage.evaluate((element) => {
    const event = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
    });
    return element.dispatchEvent(event);
  });
  expect(contextMenuAllowed).toBe(true);

  await passage.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = window.getSelection();
    if (!selection) throw new Error('Missing document selection');
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
  });

  const dockedToolbar = page.locator(
    '.selection-context-toolbar[data-popover-dock]',
  );
  await expect(dockedToolbar).toHaveAttribute('data-popover-dock', 'bottom');
  await expectSelectionToolbarOutsideSelection(page);

  const toolbarVsChat = await page.evaluate(() => {
    const toolbar = document.querySelector<HTMLElement>(
      '.selection-context-toolbar[data-popover-dock]',
    );
    const chatRoot = document.querySelector<HTMLElement>(
      '[data-chat-thread-root]',
    );
    const inputSurface = document.querySelector<HTMLElement>(
      '[data-chat-input-surface]',
    );
    if (!toolbar || !chatRoot || !inputSurface) return null;
    const tb = toolbar.getBoundingClientRect();
    const cr = chatRoot.getBoundingClientRect();
    const inp = inputSurface.getBoundingClientRect();
    return {
      aboveInput: tb.bottom <= inp.top + 1,
      insideChatBottom: Math.abs(cr.bottom - tb.bottom - 12) <= 4,
      centeredDelta: Math.abs(
        tb.left + tb.width / 2 - (cr.left + cr.width / 2),
      ),
    };
  });
  expect(toolbarVsChat).not.toBeNull();
  expect(toolbarVsChat?.aboveInput).toBe(true);
  expect(toolbarVsChat?.insideChatBottom).toBe(true);
  expect(toolbarVsChat?.centeredDelta ?? 999).toBeLessThanOrEqual(4);

  // Simulate soft keyboard opening when focusing the comment form via visualViewport.
  await page.evaluate(() => {
    const listeners = new Set<EventListenerOrEventListenerObject>();
    const fakeVv = {
      offsetLeft: 0,
      offsetTop: 0,
      width: 390,
      height: 460,
      scale: 1,
      pageLeft: 0,
      pageTop: 0,
      addEventListener: (
        _type: string,
        cb: EventListenerOrEventListenerObject,
      ) => listeners.add(cb),
      removeEventListener: (
        _type: string,
        cb: EventListenerOrEventListenerObject,
      ) => listeners.delete(cb),
      dispatchResize: () => {
        for (const cb of listeners) {
          if (typeof cb === 'function') cb(new Event('resize'));
          else cb.handleEvent(new Event('resize'));
        }
      },
    };
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: fakeVv,
    });
  });

  await page
    .getByRole('button', { name: 'Comment on selection', exact: true })
    .tap();
  const commentInput = page.getByRole('textbox', {
    name: 'Comment',
    exact: true,
  });
  await expect(commentInput).toBeVisible();

  const popoverMetrics = await commentInput.evaluate((input) => {
    const panel = input.closest<HTMLElement>('[data-floating-chrome]');
    if (!panel) return null;
    const rect = panel.getBoundingClientRect();
    return {
      dock: panel.dataset.popoverDock,
      bottom: rect.bottom,
      top: rect.top,
    };
  });
  expect(popoverMetrics?.dock).toBe('bottom');
  expect(popoverMetrics?.bottom ?? 999).toBeLessThanOrEqual(450);
  expect(popoverMetrics?.top ?? 0).toBeGreaterThanOrEqual(12);

  await commentInput.fill('Docked touch comment');
  await page.getByRole('button', { name: 'Add to input', exact: true }).tap();
  await expect(
    page.locator('[data-chat-input-surface] [data-quoted-comment]'),
  ).toHaveCount(1);
});

test('Note touch selection flips docked toolbar to top near bottom edge and scrolls edit formatting in one row', async ({
  page,
}) => {
  await openNewCanvas(page);
  await page.keyboard.press('Escape');
  const canvasId = page.url().split('/canvas/')[1]?.split(/[?#]/)[0];

  const lines = Array.from(
    { length: 36 },
    (_, index) => `Paragraph ${index + 1} with selectable prose.`,
  ).join('\n\n');
  const created = await page.request.post(`/api/canvas/${canvasId}/execute`, {
    data: {
      edits: personEdits([
        {
          type: 'CREATE_NODES',
          nodes: [
            {
              id: 'node-touch-dock-note',
              nodeType: 'note',
              position: { x: 80, y: 80 },
              size: { width: 320, height: 240 },
              data: { label: 'Touch Note', content: lines },
            },
          ],
        },
      ]),
    },
  });
  expect(created.ok(), await created.text()).toBe(true);

  await page.setViewportSize({ width: 390, height: 700 });
  await page.goto(`/studio/${canvasId}`);
  await expect(page.locator('[data-canvas-panel="left"]')).toBeAttached({
    timeout: 30_000,
  });
  await page.evaluate(async () => {
    const actionsPath = '/src/store/previewWorkspace/actions.ts';
    const { openPreviewNode }: typeof PreviewActions = await import(
      /* @vite-ignore */ actionsPath
    );
    openPreviewNode('node-touch-dock-note', { transient: false });
  });

  const editor = page.locator('[data-preview-search-content] .ProseMirror');
  await expect(editor).toBeVisible();

  // Select first paragraph near top -> docks at bottom.
  const firstParagraph = editor.locator('p').first();
  await firstParagraph.tap();
  await firstParagraph.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
  });

  const dockedContainer = page.locator('[data-popover-dock]').filter({
    has: page.locator('.selection-context-toolbar'),
  });
  await expect(dockedContainer).toHaveAttribute('data-popover-dock', 'bottom');
  await expectSelectionToolbarOutsideSelection(page);

  // Scroll the last paragraph to the bottom visible edge of the Note preview -> flips to top!
  const lastParagraph = editor.locator('p').last();
  await lastParagraph.evaluate((element) => {
    element.scrollIntoView({ block: 'end' });
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
  });

  await expect(dockedContainer).toHaveAttribute('data-popover-dock', 'top');
  await expectSelectionToolbarOutsideSelection(page);

  // Switch to touch edit mode and verify formatting toolbar stays single-row horizontally scrollable.
  await page.getByRole('button', { name: 'Edit note', exact: true }).tap();
  await expect(editor).toHaveAttribute('contenteditable', 'true');
  await firstParagraph.scrollIntoViewIfNeeded();
  await firstParagraph.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
  });

  const formattingBar = page.locator('.selection-formatting-toolbar');
  await expect(formattingBar).toBeVisible();
  const rowMetrics = await formattingBar.evaluate((el) => ({
    height: el.getBoundingClientRect().height,
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
  }));
  expect(rowMetrics.height).toBeLessThanOrEqual(44);
  expect(rowMetrics.scrollWidth).toBeGreaterThan(rowMetrics.clientWidth);
  await expect(
    page.getByRole('button', { name: 'Comment on selection', exact: true }),
  ).toBeInViewport();
});

test('PDF touch range selection without mouseup surfaces docked toolbar and applies highlight', async ({
  page,
}) => {
  await openNewCanvas(page);
  await page.keyboard.press('Escape');
  const canvasId = page.url().split('/canvas/')[1]?.split(/[?#]/)[0];

  const upload = await page.request.post(
    `/api/canvas/${canvasId}/artifact/pdf`,
    {
      multipart: {
        file: {
          name: 'touch-selection.pdf',
          mimeType: 'application/pdf',
          buffer: Buffer.from(textPdf()),
        },
      },
    },
  );
  expect(upload.ok(), await upload.text()).toBe(true);
  const { uri }: ArtifactUploadResponse = await upload.json();

  const created = await page.request.post(`/api/canvas/${canvasId}/execute`, {
    data: {
      edits: personEdits([
        {
          type: 'CREATE_NODES',
          nodes: [
            {
              nodeType: 'pdf',
              position: { x: 100, y: 100 },
              size: { width: 400, height: 400 },
              data: {
                label: 'Touch PDF',
                src: uri,
                content: 'Touch PDF selection line',
              },
            },
          ],
        },
      ]),
    },
  });
  expect(created.ok(), await created.text()).toBe(true);

  const node = page.locator('.react-flow__node-pdf');
  await expect(node).toBeVisible();
  const nodeId = await node.getAttribute('data-id');
  if (!nodeId) throw new Error('Missing PDF node ID');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/studio/${canvasId}`);
  await expect(page.locator('[data-canvas-panel="left"]')).toBeAttached({
    timeout: 30_000,
  });
  await page.evaluate(async (id) => {
    const actionsPath = '/src/store/previewWorkspace/actions.ts';
    const { openPreviewNode }: typeof PreviewActions = await import(
      /* @vite-ignore */ actionsPath
    );
    openPreviewNode(id);
  }, nodeId);

  const reader = page.locator('[data-pdf-reader="preview"]');
  const textSpan = reader
    .locator('.textLayer span', { hasText: 'Touch PDF selection line' })
    .first();
  await expect(textSpan).toBeVisible();

  // Trigger touch pointer mode via tap, then select via native Selection + selectionchange only (no mouseup).
  await reader.tap({ position: { x: 12, y: 12 } });
  await textSpan.evaluate((span) => {
    const range = document.createRange();
    range.selectNodeContents(span);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
  });

  const dockedToolbar = page.locator(
    '.selection-context-toolbar[data-popover-dock]',
  );
  await expect(dockedToolbar).toHaveAttribute('data-popover-dock', 'bottom');
  await expectSelectionToolbarOutsideSelection(page);

  await page.getByRole('button', { name: 'Highlight Text', exact: true }).tap();
  await expect(
    reader.locator('[data-pdf-page-index] > div[style*="--pdf-highlight-bg"]'),
  ).toHaveCount(1);
});
