// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { expect, test } from '@playwright/test';

import {
  expectSelectionToolbarOutsideSelection,
  openNewCanvas,
  personEdits,
} from './helpers';

import type * as QuestionModule from '../src/components/Nodes/question/questionCompose';
import type * as CanvasModule from '../src/store/canvasStore';
import type * as ChatModule from '../src/store/chatStore';
import type * as PanelModule from '../src/store/panelStore';
import type * as PreviewActions from '../src/store/previewWorkspace/actions';
import type * as PreviewModule from '../src/store/previewWorkspace/store';
import type * as ToolModule from '../src/store/toolStore';

for (const mode of ['mouse', 'touch'] as const) {
  test(`expanded Note ${mode} preview stages a reference and focuses the adjacent conversation without sending`, async ({
    page,
  }, testInfo) => {
    await openNewCanvas(page);
    await page.keyboard.press('Escape');
    const canvasId = page.url().split('/canvas/')[1]?.split(/[?#]/)[0];
    if (!canvasId) throw new Error('Missing Space');
    const response = await page.request.post(
      `/api/canvas/${canvasId}/execute`,
      {
        data: {
          edits: personEdits([
            {
              type: 'CREATE_NODES',
              nodes: [
                {
                  id: 'node-note-comment-source',
                  nodeType: 'note',
                  data: {
                    label: 'Excerpt source',
                    content:
                      'Before **selected passage** after.\n\nSecond paragraph.',
                  },
                  position: { x: 100, y: 100 },
                },
              ],
            },
          ]),
        },
      },
    );
    expect(response.ok(), await response.text()).toBe(true);
    await expect(page.locator('.react-flow__node-note')).toHaveCount(1);
    const destination = await page.evaluate(
      async ({ canvasId, mode }) => {
        const canvasPath = '/src/store/canvasStore.ts';
        const questionPath =
          '/src/components/Nodes/question/questionCompose.ts';
        const previewPath = '/src/store/previewWorkspace/actions.ts';
        const toolPath = '/src/store/toolStore.ts';
        const chatPath = '/src/store/chatStore.ts';
        const { default: canvas, awaitQuestionCreation } = (await import(
          canvasPath
        )) as typeof CanvasModule;
        const { createQuestionNode } = (await import(
          questionPath
        )) as typeof QuestionModule;
        const { openPreviewNode } = (await import(
          previewPath
        )) as typeof PreviewActions;
        const { useToolStore } = (await import(toolPath)) as typeof ToolModule;
        const { useChatStore } = (await import(chatPath)) as typeof ChatModule;
        useToolStore.getState().setInputModePreference(mode);
        const created = createQuestionNode({
          canvasId,
          addNode: canvas.getState().addNode,
          placementPoint: { x: 600, y: 100 },
          binding: { kind: 'internal' },
          mode: 'ask',
          label: 'Comment Reader',
        });
        await awaitQuestionCreation(canvasId, created.nodeId);
        useChatStore
          .getState()
          .setDraft(created.threadId, 'Keep these instructions');
        openPreviewNode('node-note-comment-source', {
          transient: false,
          focusEditor: false,
        });
        return { nodeId: created.nodeId, threadId: created.threadId };
      },
      { canvasId, mode },
    );
    const editor = page.locator('.milkdown-note-preview .ProseMirror');
    await expect(editor).toBeVisible();
    if (mode === 'touch') await editor.tap();
    await expect(editor).toHaveAttribute(
      'contenteditable',
      mode === 'mouse' ? 'true' : 'false',
    );
    const before = await page.evaluate(async () => {
      const previewPath = '/src/store/previewWorkspace/store.ts';
      const canvasPath = '/src/store/canvasStore.ts';
      const panelPath = '/src/store/panelStore.ts';
      const { usePreviewWorkspaceStore } = (await import(
        previewPath
      )) as typeof PreviewModule;
      const { default: canvas } = (await import(
        canvasPath
      )) as typeof CanvasModule;
      const { usePanelStore } = (await import(panelPath)) as typeof PanelModule;
      return {
        workspace: usePreviewWorkspaceStore.getState().workspace,
        nodeIds: canvas.getState().nodes.map((node) => node.id),
        collapsed: usePanelStore.getState().isRightCollapsed,
        viewport: document.querySelector<HTMLElement>('.react-flow__viewport')
          ?.style.transform,
      };
    });
    let turns = 0;
    page.on('request', (request) => {
      if (
        request.method() === 'POST' &&
        /\/api\/agent(?:\?|$)/.test(request.url())
      )
        turns++;
    });
    if (mode === 'touch') {
      await editor.locator('p').first().tap();
      await editor
        .locator('p')
        .first()
        .evaluate((paragraph) => {
          const range = document.createRange();
          range.selectNodeContents(paragraph);
          const selection = window.getSelection();
          if (!selection) throw new Error('Missing document selection');
          selection.removeAllRanges();
          selection.addRange(range);
          document.dispatchEvent(new Event('selectionchange'));
        });
      await page
        .getByRole('button', { name: 'Comment on selection', exact: true })
        .tap();
    } else {
      await editor.locator('p').first().click();
      const points = await editor
        .locator('p')
        .first()
        .evaluate((paragraph) => {
          const range = document.createRange();
          if (!paragraph.firstChild || !paragraph.lastChild)
            throw new Error('Missing Note text');
          range.setStart(paragraph.firstChild, 0);
          range.collapse(true);
          const start = range.getBoundingClientRect();
          range.setStart(
            paragraph.lastChild,
            paragraph.lastChild.textContent?.length ?? 0,
          );
          range.collapse(true);
          const end = range.getBoundingClientRect();
          return {
            x: start.x,
            y: start.y + start.height / 2,
            endX: end.x,
            endY: end.y + end.height / 2,
          };
        });
      await page.mouse.move(points.x, points.y);
      await page.mouse.down();
      await page.mouse.move(points.endX, points.endY, { steps: 8 });
      await expect(page.locator('.selection-context-toolbar')).toHaveCount(0);
      await page.mouse.up();
      expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(
        'Before selected passage after.',
      );
      await expect(
        page.getByRole('button', { name: 'Comment on selection', exact: true }),
      ).toBeVisible();
      await page.screenshot({
        path: testInfo.outputPath('note-selection-toolbar.png'),
      });
      await expectSelectionToolbarOutsideSelection(page);
      await expect(
        page.locator('.selection-context-toolbar .canvas-context-toolbar'),
      ).toHaveCount(2);
      await expect(
        page
          .locator('.selection-context-toolbar')
          .getByRole('button', { name: 'Copy', exact: true }),
      ).toHaveCount(0);
      await expect(
        page
          .locator('.selection-context-toolbar')
          .getByRole('button', { name: 'Add as note', exact: true }),
      ).toHaveCount(0);
      await expect(page.locator('.ink-agent-destination-trigger')).toHaveCount(
        0,
      );
      await page
        .getByRole('button', { name: 'Comment on selection', exact: true })
        .click();
    }
    await expect(editor).toBeVisible();
    await expect(editor).toHaveAttribute(
      'contenteditable',
      mode === 'mouse' ? 'true' : 'false',
    );
    const commentInput = page.getByRole('textbox', {
      name: 'Comment',
      exact: true,
    });
    await expect(commentInput).toBeVisible();
    const addComment = page.getByRole('button', {
      name: 'Add to input',
      exact: true,
    });
    await expect(addComment).toBeDisabled();
    await expect(
      page.locator('[data-chat-input-surface] [data-quoted-comment]'),
    ).toHaveCount(0);
    await commentInput.fill('Explain this passage');
    if (mode === 'touch') await addComment.tap();
    else await addComment.click();
    await expect(
      page.getByRole('button', { name: 'View input', exact: true }),
    ).toBeVisible();
    const after = await page.evaluate(async ({ threadId }) => {
      const previewPath = '/src/store/previewWorkspace/store.ts';
      const canvasPath = '/src/store/canvasStore.ts';
      const panelPath = '/src/store/panelStore.ts';
      const chatPath = '/src/store/chatStore.ts';
      const { usePreviewWorkspaceStore } = (await import(
        previewPath
      )) as typeof PreviewModule;
      const { default: canvas } = (await import(
        canvasPath
      )) as typeof CanvasModule;
      const { usePanelStore } = (await import(panelPath)) as typeof PanelModule;
      const { useChatStore } = (await import(chatPath)) as typeof ChatModule;
      return {
        workspace: usePreviewWorkspaceStore.getState().workspace,
        nodeIds: canvas.getState().nodes.map((node) => node.id),
        collapsed: usePanelStore.getState().isRightCollapsed,
        viewport: document.querySelector<HTMLElement>('.react-flow__viewport')
          ?.style.transform,
        thread: useChatStore.getState().threadsById[threadId],
        focus: usePanelStore.getState().focusChatInputRequest,
      };
    }, destination);
    expect(after.workspace).toEqual(before.workspace);
    expect(after.nodeIds).toEqual(before.nodeIds);
    expect(after.collapsed).toBe(before.collapsed);
    expect(after.viewport).toBe(before.viewport);
    expect(after.focus).toBeNull();
    expect(after.thread.draft).toBe('Keep these instructions');
    expect(after.thread.pendingQuotedComments).toMatchObject([
      {
        quote: 'Before selected passage after.',
        comment: 'Explain this passage',
        source: {
          kind: 'note',
          canvasId,
          nodeId: 'node-note-comment-source',
          snapshotRevision: expect.any(String),
        },
      },
    ]);
    expect(turns).toBe(0);
    await page.getByRole('button', { name: 'View input', exact: true }).click();
    const composer = page.locator('textarea[name="agent-message"]');
    await expect(composer).toHaveValue('Keep these instructions');
    await expect(composer).toBeFocused();
    await expect(
      page.locator('[data-chat-input-surface] [data-quoted-comment]'),
    ).toHaveCount(1);
    await expect(page.locator('[data-chat-input-surface]')).not.toContainText(
      'snapshotRevision',
    );
    if (mode === 'mouse') {
      await page.evaluate(async () => {
        const previewPath = '/src/store/previewWorkspace/actions.ts';
        const { openPreviewNode } = (await import(
          previewPath
        )) as typeof PreviewActions;
        openPreviewNode('node-note-comment-source', {
          transient: false,
          focusEditor: true,
        });
      });
      await expect(editor).toBeVisible();
      await editor.locator('p').first().click({ clickCount: 3 });
      await page
        .getByRole('button', { name: 'Comment on selection', exact: true })
        .click();
      await page.locator('.ink-agent-destination-trigger').click();
      const menu = page.getByRole('menu', { name: 'Comment destination' });
      // The menu opens on Continue; a new conversation is on the New tab.
      await menu
        .getByRole('menuitemradio', { name: 'New', exact: true })
        .click();
      await expect(
        menu.getByRole('menuitem', { name: 'Chat Built-In Pi', exact: true }),
      ).toBeVisible();
      await menu
        .getByRole('menuitem', { name: 'Agent Built-In Pi', exact: true })
        .click();
      await page
        .getByRole('textbox', { name: 'Comment', exact: true })
        .fill('New discussion');
      await page
        .getByRole('button', { name: 'Add to input', exact: true })
        .click();
      await expect(
        page.getByRole('button', { name: 'View input', exact: true }),
      ).toBeVisible();
      const drafts = await page.evaluate(async () => {
        const chatPath = '/src/store/chatStore.ts';
        const { useChatStore } = (await import(chatPath)) as typeof ChatModule;
        return Object.values(useChatStore.getState().threadsById).filter(
          (thread) => thread.pendingQuotedComments.length,
        );
      });
      expect(drafts).toHaveLength(2);
      expect(drafts.every((thread) => thread.messages.length === 0)).toBe(true);
      expect(await page.locator('.react-flow__node-question').count()).toBe(1);
      expect(turns).toBe(0);
      await editor.locator('p').first().click({ clickCount: 3 });
      await page
        .getByRole('button', { name: 'Inline math', exact: true })
        .click();
      await page
        .getByRole('textbox', { name: 'Inline math', exact: true })
        .fill('x + y');
      await page
        .getByRole('button', { name: 'Apply inline math', exact: true })
        .click();
      await expect(editor.locator('.katex').first()).toBeVisible();
    }
  });
}
