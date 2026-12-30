// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { expect, test } from '@playwright/test';

import type * as AgentApiModule from '../src/api/agent';
import type * as MessagesModule from '../src/components/Messages/MessageList';
import type * as ReviewModule from '../src/components/Panels/ChatPanel/ChangeReviewCard';
import type * as ComposerModule from '../src/components/Panels/ChatPanel/ThreadChatInput';
import type * as StreamModule from '../src/hooks/useAgentStream';
import type * as SessionModule from '../src/hooks/useChatSession';
import type * as ChangesModule from '../src/store/acpThreadChangesStore';
import type * as CanvasModule from '../src/store/canvasStore';
import type * as ChatModule from '../src/store/chatStore';
import type * as ReactModule from 'react';
import type * as DomModule from 'react-dom/client';

interface QueueHarness {
  sent: string[];
  finish: () => void;
}

test.use({ hasTouch: false });

test('queues, removes, pauses and resumes through the real composer', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 380, height: 800 });
  await page.goto('/playground/chat-performance?messages=0');
  await expect(page.locator('textarea[name="agent-message"]')).toBeVisible({
    timeout: 45000,
  });
  await page.evaluate(async () => {
    const reactPath = '/node_modules/.vite/deps/react.js';
    const domPath = '/node_modules/.vite/deps/react-dom_client.js';
    const composerPath = '/src/components/Panels/ChatPanel/ThreadChatInput.tsx';
    const messagesPath = '/src/components/Messages/MessageList.tsx';
    const reviewPath = '/src/components/Panels/ChatPanel/ChangeReviewCard.tsx';
    const changesPath = '/src/store/acpThreadChangesStore.ts';
    const streamPath = '/src/hooks/useAgentStream.ts';
    const sessionPath = '/src/hooks/useChatSession.ts';
    const chatPath = '/src/store/chatStore.ts';
    const canvasPath = '/src/store/canvasStore.ts';
    const apiPath = '/src/api/agent.ts';
    const [
      { default: React },
      { default: ReactDOM },
      { ThreadChatInput },
      { MessageList },
      { ChangeReviewCard },
      { useAcpThreadChangesStore },
      { useAgentStream },
      { ChatSessionProvider },
      { useChatStore },
      { default: canvas },
      { agentApi },
    ] = await Promise.all([
      import(reactPath) as Promise<{ default: typeof ReactModule }>,
      import(domPath) as Promise<{ default: typeof DomModule }>,
      import(composerPath) as Promise<typeof ComposerModule>,
      import(messagesPath) as Promise<typeof MessagesModule>,
      import(reviewPath) as Promise<typeof ReviewModule>,
      import(changesPath) as Promise<typeof ChangesModule>,
      import(streamPath) as Promise<typeof StreamModule>,
      import(sessionPath) as Promise<typeof SessionModule>,
      import(chatPath) as Promise<typeof ChatModule>,
      import(canvasPath) as Promise<typeof CanvasModule>,
      import(apiPath) as Promise<typeof AgentApiModule>,
    ]);
    const session = {
      threadId: 'queue-e2e',
      canvasId: '',
      ownerCanvasId: '',
      conversationView: null,
    };
    canvas.getState()._setStateRaw({ canvasId: '', nodes: [], edges: [] });
    useChatStore
      .getState()
      .setAgentBinding(session.threadId, { kind: 'internal' });
    useAcpThreadChangesStore.setState({
      byThread: {
        [session.threadId]: [
          {
            id: 'queue-layout-change',
            kind: 'create',
            label: 'Created: Review note',
            nodeId: 'review-note',
            revertDeltas: [
              {
                type: 'DELETE_NODE',
                node: {
                  id: 'review-note',
                  type: 'note',
                  position: { x: 0, y: 0 },
                  data: { label: 'Review note', content: 'Review changes' },
                },
              },
            ],
          },
        ],
      },
    });
    const harness: QueueHarness = { sent: [], finish: () => undefined };
    (window as Window & { queueHarness?: QueueHarness }).queueHarness = harness;
    agentApi.streamMessage = async (content, threadId, _mode, callbacks) => {
      harness.sent.push(content);
      callbacks.onAccepted?.({
        threadId,
        turnStartSeq: harness.sent.length * 10,
      });
      if (harness.sent.length === 1)
        await new Promise<void>((resolve) => {
          harness.finish = resolve;
        });
      callbacks.onEvent({ type: 'done', data: { message: 'Done' } });
      callbacks.onComplete();
    };
    agentApi.stopThread = async () => ({ stopped: false, acceptance: null });
    function Composer() {
      const stream = useAgentStream(session);
      return React.createElement(
        ChatSessionProvider,
        { value: session },
        React.createElement(
          React.Fragment,
          null,
          React.createElement(MessageList, {
            messages: [
              {
                id: 'alignment-answer',
                role: 'assistant',
                segments: [
                  {
                    kind: 'text',
                    text: 'The existing implementation keeps queued messages separate from the conversation.',
                  },
                ],
              },
            ],
            isLoading: false,
          }),
          React.createElement(
            'div',
            {
              className: 'px-3 pb-2',
            },
            React.createElement(
              ThreadChatInput,
              {
                mode: 'operate',
                connectedTop: true,
                isStreaming: stream.isLoading,
                onStop: stream.stopStream,
                onSubmit: (event, mode, draft) => {
                  event.preventDefault();
                  void stream.startStream(draft, mode);
                },
              },
              React.createElement(ChangeReviewCard, {
                canvasId: session.canvasId,
                threadId: session.threadId,
              }),
            ),
          ),
        ),
      );
    }
    const fixture = document.querySelector('[data-chat-performance-fixture]');
    if (!(fixture instanceof HTMLElement)) throw new Error('Missing fixture');
    fixture.style.display = 'none';
    const host = document.createElement('div');
    host.className =
      'bg-surface fixed inset-0 mx-auto flex h-full w-full max-w-xl flex-col gap-2 pt-4';
    document.body.append(host);
    ReactDOM.createRoot(host).render(React.createElement(Composer));
  });
  const input = page.locator('textarea[name="agent-message"]:visible');
  await input.fill('First task');
  await input.press('Enter');
  await expect(
    page.getByRole('button', { name: 'Stop', exact: true }),
  ).toBeVisible();
  const longTask =
    'Review the implementation and its failure paths before making further changes.'.repeat(
      20,
    );
  await input.fill(longTask);
  await input.press('Enter');
  await expect(input).toHaveValue('');
  const queue = page.getByRole('region', { name: 'Queued messages' });
  await expect(queue.getByRole('listitem')).toHaveCount(1);
  await input.fill('A second queued task');
  await page.getByRole('button', { name: 'Add to queue', exact: true }).hover();
  await expect(page.getByRole('tooltip')).toContainText('Add to queue (Enter)');
  await page.getByRole('button', { name: 'Add to queue', exact: true }).click();
  await expect(queue.getByRole('listitem')).toHaveCount(2);
  await expect(queue.locator('[data-chat-user-message]')).toHaveCount(0);
  expect(await queue.evaluate((el) => el.clientHeight)).toBeLessThanOrEqual(
    140,
  );
  const short = queue.getByRole('listitem').last();
  await expect(short.locator('[data-queue-preview]')).toHaveText(
    'A second queued task',
  );
  const preview = queue.locator('li button[aria-expanded]').first();
  await expect(preview).toHaveAccessibleName(
    /^Edit queued message: 1 · Review/,
  );
  const edited = 'Review the implementation, including failure paths.';
  await input.fill('Independent draft');
  await preview.click();
  const editor = queue.getByRole('textbox', { name: 'Edit queued message' });
  await expect(editor).toHaveValue(longTask);
  await expect(editor).toBeFocused();
  await expect(editor).toHaveCSS('border-top-width', '0px');
  await editor.fill(edited);
  await page.screenshot({ path: testInfo.outputPath('queue-edit.png') });
  await editor.press('Escape');
  await expect(preview).toBeFocused();
  await expect(preview).toContainText(edited);
  await expect(input).toHaveValue('Independent draft');
  await expect(queue.getByRole('status')).toHaveText(['Queued']);
  await expect(queue).not.toContainText('Queued messages are lost on reload.');
  const firstRow = queue.getByRole('listitem').first();
  const removeOverlay = firstRow.locator(':scope > .absolute').filter({
    has: page.getByRole('button', { name: 'Remove from queue' }),
  });
  const firstRemove = firstRow.getByRole('button', {
    name: 'Remove from queue',
  });
  await input.focus();
  await page.mouse.move(1, 1);
  await expect(removeOverlay).toHaveCSS('position', 'absolute');
  await expect(removeOverlay).toHaveCSS('opacity', '0');
  const messageBounds = await preview.boundingBox();
  await preview.hover();
  await expect(removeOverlay).toHaveCSS('opacity', '1');
  expect(await preview.boundingBox()).toEqual(messageBounds);
  await page.mouse.move(1, 1);
  await expect(removeOverlay).toHaveCSS('opacity', '0');
  await firstRemove.focus();
  await expect(removeOverlay).toHaveCSS('opacity', '1');
  await input.focus();
  for (const [width, scrollbar] of [
    [380, 8],
    [900, 8],
    [380, 0],
    [900, 0],
  ]) {
    await page.setViewportSize({ width, height: 800 });
    const transcript = page.getByRole('log');
    await transcript.evaluate((element, scrollbar) => {
      element.style.scrollbarWidth = scrollbar === 0 ? 'none' : 'auto';
    }, scrollbar);
    await expect
      .poll(() =>
        transcript.evaluate((element) =>
          element.style.getPropertyValue('--chat-scrollbar-width'),
        ),
      )
      .toBe(`${scrollbar}px`);
    await expect(input).toBeInViewport();
    await expect(queue).toBeInViewport();
    const layout = await queue.evaluate((element) => {
      const review = element.nextElementSibling;
      const composer =
        review?.nextElementSibling?.querySelector('.group\\/composer');
      const composerArea = element.parentElement;
      if (!review || !composer || !composerArea)
        throw new Error('Missing connected composer');
      const message = document.querySelector(
        '[data-chat-message-id="alignment-answer"]',
      );
      const row = element.querySelector('li');
      const status = element.querySelector('button[aria-controls]');
      const bubble = row;
      if (!message || !status || !bubble)
        throw new Error('Missing message alignment targets');
      const messageStyle = getComputedStyle(message);
      return {
        queueBottom: element.getBoundingClientRect().bottom,
        reviewTop: review.getBoundingClientRect().top,
        reviewBottom: review.getBoundingClientRect().bottom,
        composerTop: composer.getBoundingClientRect().top,
        composerLeft: composer.getBoundingClientRect().left,
        composerRight: composer.getBoundingClientRect().right,
        leftInset:
          composer.getBoundingClientRect().left -
          composerArea.getBoundingClientRect().left,
        rightInset:
          composerArea.getBoundingClientRect().right -
          composer.getBoundingClientRect().right,
        queueLeft: element.getBoundingClientRect().left,
        queueRight: element.getBoundingClientRect().right,
        messageLeft:
          message.getBoundingClientRect().left +
          parseFloat(messageStyle.paddingLeft),
        messageRight:
          message.getBoundingClientRect().right -
          parseFloat(messageStyle.paddingRight),
        statusLeft: status.getBoundingClientRect().left,
        bubbleRight: bubble.getBoundingClientRect().right,
        queueBackground: getComputedStyle(element).backgroundColor,
        queueBorder: getComputedStyle(element).borderTopWidth,
        composerOverflow: getComputedStyle(composerArea).overflow,
      };
    });
    expect(layout.queueBottom).toBeLessThanOrEqual(layout.reviewTop);
    expect(
      Math.abs(layout.reviewBottom - layout.composerTop),
    ).toBeLessThanOrEqual(1);
    for (const edge of ['Left', 'Right'] as const) {
      expect(
        Math.abs(layout[`queue${edge}`] - layout[`composer${edge}`]),
      ).toBeLessThanOrEqual(1);
      expect(
        Math.abs(layout[`message${edge}`] - layout[`composer${edge}`]),
      ).toBeLessThanOrEqual(1);
    }
    expect(Math.abs(layout.statusLeft - layout.queueLeft)).toBeLessThanOrEqual(
      1,
    );
    expect(
      Math.abs(layout.bubbleRight - layout.composerRight),
    ).toBeLessThanOrEqual(1);
    expect(layout.queueBackground).toBe('rgba(0, 0, 0, 0)');
    expect(layout.queueBorder).toBe('0px');
    expect(layout.composerOverflow).toBe('visible');
    expect(layout.leftInset).toBe(12);
    expect(layout.rightInset).toBe(12);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    await preview.hover();
    await expect(removeOverlay).toHaveCSS('opacity', '1');
    await page.screenshot({
      path: testInfo.outputPath(
        `queue-${width}${scrollbar === 0 ? '-overlay' : ''}.png`,
      ),
    });
  }
  await page.evaluate(() => document.documentElement.classList.add('dark'));
  await page.screenshot({
    path: testInfo.outputPath('queue-dark.png'),
    animations: 'disabled',
  });
  await page.evaluate(() => document.documentElement.classList.remove('dark'));
  await short.locator('button[aria-expanded]').click();
  await editor.fill('Changed second task');
  await input.focus();
  await expect(short).toContainText('Changed second task');
  await page.setViewportSize({ width: 380, height: 800 });
  await input.fill('Check the next step. '.repeat(5));
  await input.press('Enter');
  await expect(queue.getByRole('listitem')).toHaveCount(3);
  await queue.getByRole('button', { name: 'Collapse queue' }).click();
  await expect(queue.getByRole('list')).toBeHidden();
  await page.setViewportSize({ width: 900, height: 800 });
  await expect(queue.getByRole('list')).toBeHidden();
  await page.setViewportSize({ width: 380, height: 800 });
  await queue.getByRole('button', { name: 'Expand queue' }).click();
  await queue.getByRole('listitem').last().hover();
  await queue.getByRole('button', { name: 'Remove from queue' }).last().click();
  await expect(queue.getByRole('listitem')).toHaveCount(2);
  await queue.getByRole('listitem').last().hover();
  await queue.getByRole('button', { name: 'Remove from queue' }).last().click();
  await expect(queue.getByRole('listitem')).toHaveCount(1);
  await page.evaluate(async () => {
    const path = '/src/store/chatStore.ts';
    const { useChatStore } = (await import(path)) as typeof ChatModule;
    useChatStore.getState().setQuotedComments('queue-e2e', [
      {
        quote: 'Queue paused (2)',
        comment: 'Remove the count',
        contextBefore: '',
        contextAfter: '',
      },
    ]);
  });
  await input.press('Enter');
  const commentRow = queue.getByRole('listitem').last();
  await expect(commentRow.locator('[data-queue-preview]')).toHaveText(
    'Remove the count',
  );
  await commentRow.locator('button[aria-expanded]').click();
  await commentRow.getByText('Remove the count', { exact: true }).click();
  const comment = commentRow.locator('textarea[name="quoted-comment"]');
  await comment.fill('Keep the status');
  await comment.press('Escape');
  await expect(commentRow.locator('blockquote')).toHaveText('Queue paused (2)');
  await page.screenshot({ path: testInfo.outputPath('queue-comment.png') });
  await input.focus();
  await expect(commentRow.locator('[data-queue-preview]')).toHaveText(
    'Keep the status',
  );
  await commentRow.hover();
  await commentRow.getByRole('button', { name: 'Remove from queue' }).click();
  await expect(queue.getByRole('listitem')).toHaveCount(1);
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await page.evaluate(() =>
    (window as Window & { queueHarness?: QueueHarness }).queueHarness?.finish(),
  );
  await expect(queue.getByRole('status')).toHaveText('Queue paused');
  const resume = queue.getByRole('button', { name: 'Resume queue' });
  await expect(resume).toBeEnabled();
  await resume.focus();
  await page.screenshot({ path: testInfo.outputPath('queue-paused.png') });
  await resume.press('Enter');
  await expect(queue).toHaveCount(0);
  expect(
    await page.evaluate(
      () =>
        (window as Window & { queueHarness?: QueueHarness }).queueHarness?.sent,
    ),
  ).toEqual(['First task', edited]);
});
