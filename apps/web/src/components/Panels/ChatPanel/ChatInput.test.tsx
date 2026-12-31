// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ChatSessionProvider } from '@/hooks/useChatSession';
import {
  dropNodesOnChatAtPoint,
  HUABU_CHAT_NODES_MIME,
} from '@/utils/io/chatNodeDrop';

import { ChatInput, type ChatInputProps } from './ChatInput';

import type { ChatMessage } from '@/store/chatTypes';
import type { ChatAttachment, QuotedComment } from '@huabu/shared';

const chatState = {
  pendingAttachments: [] as ChatAttachment[],
  selectionAttachment: null,
  addPendingAttachment: vi.fn(),
  removePendingAttachment: vi.fn(),
  pendingQuotedComments: [] as QuotedComment[],
  updateQuotedComment: vi.fn(),
  removeQuotedComment: vi.fn(),
  setQuotedComments: vi.fn(),
  messages: [] as ChatMessage[],
};

const panelState: {
  isStudio: boolean;
  focusChatInputRequest: { threadId: string; nonce: number } | null;
} = {
  isStudio: false,
  focusChatInputRequest: null,
};

vi.mock('@/store/chatStore', () => {
  const useChatStore = Object.assign(
    (selector: (state: typeof chatState) => unknown) => selector(chatState),
    { getState: () => chatState },
  );
  return {
    selectThreadMessages: () => chatState.messages,
    selectThreadPendingAttachments: () => chatState.pendingAttachments,
    selectThreadQuotedComments: () =>
      chatState.pendingQuotedComments.map((comment, index) => ({
        ...comment,
        draftId: `draft-${index}`,
      })),
    useChatStore,
  };
});

vi.mock('@/store/panelStore', () => ({
  usePanelStore: (selector: (state: typeof panelState) => unknown) =>
    selector(panelState),
}));

const canvasMockState = {
  canvasId: null as string | null,
  nodes: [] as Array<{
    id: string;
    type: string;
    data: Record<string, unknown>;
  }>,
};

vi.mock('@/store/canvasStore', () => ({
  default: Object.assign(
    (selector: (state: typeof canvasMockState) => unknown) =>
      selector(canvasMockState),
    { getState: () => canvasMockState },
  ),
}));

vi.mock('@/store/previewWorkspace/store', () => {
  const previewWorkspaceMockState = {
    isStudio: false,
    openPreviewTarget: vi.fn(),
  };
  return {
    usePreviewWorkspaceStore: Object.assign(
      (selector: (state: typeof previewWorkspaceMockState) => unknown) =>
        selector(previewWorkspaceMockState),
      { getState: () => previewWorkspaceMockState },
    ),
  };
});

vi.mock('@/store/previewWorkspace/actions', () => ({
  openConversationThread: vi.fn(),
}));

vi.mock('@/store/workspaceStore', () => {
  const workspaceMockState = {
    workspaceId: null as string | null,
    spaceTitles: {} as Record<string, string>,
    spaceSummaries: {} as Record<string, { updatedAt: number }>,
  };
  return {
    useWorkspaceStore: Object.assign(
      (selector: (state: typeof workspaceMockState) => unknown) =>
        selector(workspaceMockState),
      { getState: () => workspaceMockState },
    ),
  };
});

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

vi.mock('./ContextUsageRing', () => ({
  ContextUsageRing: () => <span data-builtin-usage />,
}));
vi.mock('./ChatContextSources', () => ({
  ChatContextSources: ({
    adjacentNodeSourceId,
  }: {
    adjacentNodeSourceId?: string;
  }) => (
    <div data-chat-context-sources data-adjacent-node={adjacentNodeSourceId} />
  ),
}));
vi.mock('./SlashCommandMenu', () => ({ SlashCommandMenu: () => null }));
vi.mock('./useSlashCommandTypeahead', () => ({
  useSlashCommandTypeahead: () => ({
    slashState: null,
    slashMenuRef: { current: null },
    syncCaret: vi.fn(),
    acceptSlashCommand: vi.fn(),
    handleKeyDown: () => false,
  }),
}));

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  panelState.focusChatInputRequest = null;
  chatState.pendingAttachments = [];
  chatState.pendingQuotedComments = [];
  chatState.messages = [];
  chatState.updateQuotedComment.mockClear();
  chatState.removeQuotedComment.mockClear();
  chatState.setQuotedComments.mockClear();
  chatState.addPendingAttachment.mockClear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('ChatInput', () => {
  function renderQuotedInput(
    value = '',
    isStreaming = false,
    submitDisabled = false,
    queueSubmission = false,
    sessionUsage?: ChatInputProps['sessionUsage'],
  ) {
    const onSubmit = vi.fn();
    const onChange = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() =>
      root?.render(
        <ChatSessionProvider
          value={{
            threadId: 'thread-test',
            canvasId: 'canvas-test',
            ownerCanvasId: 'canvas-test',
            conversationView: null,
          }}
        >
          <ChatInput
            value={value}
            onChange={onChange}
            onSubmit={onSubmit}
            onStop={vi.fn()}
            mode="ask"
            isStreaming={isStreaming}
            submitDisabled={submitDisabled}
            queueSubmission={queueSubmission}
            sessionUsage={sessionUsage}
          />
        </ChatSessionProvider>,
      ),
    );
    return { onSubmit, onChange };
  }

  it.each([false, true])(
    'keeps external usage separate from built-in estimates (external=%s)',
    (external) => {
      renderQuotedInput(
        '',
        false,
        false,
        false,
        external ? { usage: null, tokenUsage: null } : undefined,
      );
      expect(container?.querySelector('[data-builtin-usage]') !== null).toBe(
        !external,
      );
      expect(container?.textContent?.includes('chat.sessionUsage')).toBe(
        external,
      );
    },
  );

  it('queues via Enter and the submit button while retaining a separate Stop action', () => {
    const { onSubmit } = renderQuotedInput('Next task', true, false, true);
    expect(container?.querySelector('[aria-label="chat.stop"]')).not.toBeNull();
    const queueButton = container?.querySelector<HTMLButtonElement>(
      '[aria-label="chat.addToQueue"]',
    );
    expect(queueButton?.disabled).toBe(false);
    act(() => queueButton?.click());
    expect(onSubmit).toHaveBeenCalledTimes(1);
    const textarea = container?.querySelector('textarea');
    act(() =>
      textarea?.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    expect(onSubmit).toHaveBeenCalledTimes(2);
    act(() => {
      textarea?.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          shiftKey: true,
          bubbles: true,
        }),
      );
      textarea?.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          isComposing: true,
          bubbles: true,
        }),
      );
    });
    expect(onSubmit).toHaveBeenCalledTimes(2);
  });

  it('steers with Cmd/Ctrl+Enter only while a turn is running', () => {
    const { onSubmit } = renderQuotedInput('Change course', true, false, true);
    const textarea = container?.querySelector('textarea');
    const press = (init: KeyboardEventInit) =>
      act(() => {
        textarea?.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Enter',
            bubbles: true,
            cancelable: true,
            ...init,
          }),
        );
      });
    press({});
    press({ metaKey: true });
    press({ ctrlKey: true });
    expect(onSubmit.mock.calls.map((call) => call[2])).toEqual([
      false,
      true,
      true,
    ]);
  });

  describe('steer preview while Cmd/Ctrl is held', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    function key(type: 'keydown' | 'keyup', init: KeyboardEventInit) {
      act(() => {
        container?.querySelector('textarea')?.dispatchEvent(
          new KeyboardEvent(type, {
            bubbles: true,
            cancelable: true,
            ...init,
          }),
        );
      });
    }
    const sendLabel = () =>
      container
        ?.querySelector('button[type="submit"]')
        ?.getAttribute('aria-label');

    it('turns the send button into a steer button after a short hold, and back on release', () => {
      renderQuotedInput('Change course', true, false, true);
      expect(sendLabel()).toBe('chat.addToQueue');
      key('keydown', { key: 'Meta', metaKey: true });
      act(() => vi.advanceTimersByTime(100));
      expect(sendLabel()).toBe('chat.addToQueue');
      act(() => vi.advanceTimersByTime(60));
      expect(sendLabel()).toBe('chat.steerNow');
      key('keyup', { key: 'Meta' });
      expect(sendLabel()).toBe('chat.addToQueue');
    });

    it('does not flash for a quick chord such as Cmd+C', () => {
      renderQuotedInput('Change course', true, false, true);
      key('keydown', { key: 'Meta', metaKey: true });
      key('keydown', { key: 'c', metaKey: true });
      act(() => vi.advanceTimersByTime(300));
      expect(sendLabel()).toBe('chat.addToQueue');
    });

    it('previews nothing when no turn is running or nothing can be sent', () => {
      renderQuotedInput('Change course', false, false, true);
      key('keydown', { key: 'Control', ctrlKey: true });
      act(() => vi.advanceTimersByTime(300));
      expect(sendLabel()).toBe('chat.addToQueue');
      act(() => root?.unmount());
      renderQuotedInput('', true, false, true);
      key('keydown', { key: 'Control', ctrlKey: true });
      act(() => vi.advanceTimersByTime(300));
      expect(sendLabel()).toBe('chat.addToQueue');
    });

    it('keeps the preview when focus moves to the send button for the click', () => {
      const { onSubmit } = renderQuotedInput(
        'Change course',
        true,
        false,
        true,
      );
      const textarea = container?.querySelector('textarea');
      const button = container?.querySelector<HTMLButtonElement>(
        'button[type="submit"]',
      );
      act(() => textarea?.focus());
      key('keydown', { key: 'Meta', metaKey: true });
      act(() => vi.advanceTimersByTime(200));
      expect(sendLabel()).toBe('chat.steerNow');
      // A browser focuses the button on mouse down, before the click.
      act(() => button?.focus());
      expect(sendLabel()).toBe('chat.steerNow');
      act(() => button?.click());
      expect(onSubmit.mock.calls[0]?.[2]).toBe(true);
      // The key coming up anywhere ends the preview.
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Meta' }));
      });
      expect(sendLabel()).toBe('chat.addToQueue');
    });

    it('steers when the previewing button is clicked', () => {
      const { onSubmit } = renderQuotedInput(
        'Change course',
        true,
        false,
        true,
      );
      key('keydown', { key: 'Meta', metaKey: true });
      act(() => vi.advanceTimersByTime(200));
      act(() =>
        container
          ?.querySelector<HTMLButtonElement>('button[type="submit"]')
          ?.click(),
      );
      expect(onSubmit).toHaveBeenCalledOnce();
      expect(onSubmit.mock.calls[0]?.[2]).toBe(true);
    });
  });

  it.each(['', '   '])('does not queue an empty draft %j', (value) => {
    const { onSubmit } = renderQuotedInput(value, true, false, true);
    const queueButton = container?.querySelector<HTMLButtonElement>(
      '[aria-label="chat.addToQueue"]',
    );
    expect(queueButton?.disabled).toBe(true);
    act(() => queueButton?.click());
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('keeps the draft editable while history blocks both button and keyboard submission', () => {
    const { onSubmit } = renderQuotedInput('Unsent draft', false, true);
    const textarea = container?.querySelector('textarea');
    expect(textarea?.disabled).toBe(false);
    expect(textarea?.value).toBe('Unsent draft');
    expect(
      container?.querySelector<HTMLButtonElement>('[aria-label="chat.send"]')
        ?.disabled,
    ).toBe(true);
    act(() => {
      textarea?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
      container
        ?.querySelector('form')
        ?.dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it.each(['Explain this.', '   '])(
    'displays quoted comments without an editor and gates quote-only send for %j',
    (comment) => {
      chatState.pendingQuotedComments = [
        {
          quote: 'Original reply',
          contextBefore: 'Before ',
          contextAfter: ' after',
          comment,
        },
      ];
      const { onSubmit } = renderQuotedInput();
      expect(container?.querySelector('blockquote')?.textContent).toBe(
        'Original reply',
      );
      expect(container?.querySelector('input')).toBeNull();
      expect(container?.querySelector('details')).toBeNull();
      expect(container?.textContent).not.toContain('Before');
      expect(container?.textContent).not.toContain(' after');
      expect(
        container
          ?.querySelector('[data-quoted-comment]')
          ?.classList.contains('border'),
      ).toBe(false);
      expect(
        container?.querySelector('[aria-label="messages.editQuotedComment"]')
          ?.textContent,
      ).toBe(comment);
      expect(container?.querySelector('textarea')?.value).toBe('');
      const send = container?.querySelector<HTMLButtonElement>(
        'button[type="submit"]',
      );
      expect(send?.disabled).toBe(!comment.trim());
      act(() => send?.click());
      expect(onSubmit).toHaveBeenCalledTimes(comment.trim() ? 1 : 0);
    },
  );

  it('allows editing and removing a quoted comment without rewriting the main draft', () => {
    chatState.pendingQuotedComments = [
      {
        quote: 'Original reply',
        contextBefore: '',
        contextAfter: '',
        comment: 'Explain.',
      },
    ];
    const { onChange } = renderQuotedInput('General instructions');
    act(() =>
      container
        ?.querySelector<HTMLButtonElement>(
          '[aria-label="messages.editQuotedComment"]',
        )
        ?.click(),
    );
    const input = container?.querySelector<HTMLTextAreaElement>(
      'textarea[name="quoted-comment"]',
    );
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )?.set?.call(input, 'Updated comment');
      input?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(chatState.updateQuotedComment).toHaveBeenCalledWith(
      'thread-test',
      0,
      'Updated comment',
    );
    act(() =>
      container
        ?.querySelector<HTMLButtonElement>(
          'button[aria-label="messages.removeQuotedComment"]',
        )
        ?.click(),
    );
    expect(chatState.removeQuotedComment).toHaveBeenCalledWith(
      'thread-test',
      0,
    );
    expect(onChange).not.toHaveBeenCalled();
  });

  it.each([
    ['Control', true, false, false, false, [false]],
    ['Command', false, true, false, false, [false]],
    ['Control while busy without a queue', true, false, true, false, []],
    ['Control while busy, steering', true, false, true, true, [true]],
  ])(
    'submits an edited quote through the composer with %s+Enter',
    (_label, ctrlKey, metaKey, isStreaming, queueSubmission, steers) => {
      chatState.pendingQuotedComments = [
        {
          quote: 'Original reply',
          contextBefore: '',
          contextAfter: '',
          comment: 'Explain.',
        },
      ];
      const { onSubmit } = renderQuotedInput(
        '',
        isStreaming,
        false,
        queueSubmission,
      );
      act(() =>
        container
          ?.querySelector<HTMLButtonElement>(
            '[aria-label="messages.editQuotedComment"]',
          )
          ?.click(),
      );
      act(() =>
        container
          ?.querySelector('textarea[name="quoted-comment"]')
          ?.dispatchEvent(
            new KeyboardEvent('keydown', {
              key: 'Enter',
              bubbles: true,
              cancelable: true,
              ctrlKey,
              metaKey,
            }),
          ),
      );
      expect(onSubmit.mock.calls.map((call) => call[2])).toEqual(steers);
      expect(document.activeElement).toBe(
        container?.querySelector('textarea[name="agent-message"]'),
      );
    },
  );

  it('shows a single-line quotation preview and the complete comment without modifying the textarea', () => {
    chatState.pendingQuotedComments = [
      {
        quote: 'Long passage. '.repeat(30),
        contextBefore: '',
        contextAfter: '',
        comment: 'Explain this in detail.\nKeep the entire comment visible.',
      },
    ];
    renderQuotedInput();
    const quote = container?.querySelector('blockquote button');
    expect(quote?.classList.contains('truncate')).toBe(true);
    expect(quote?.textContent).toBe('Long passage. '.repeat(30));
    expect(quote?.getAttribute('title')).toBeNull();
    expect(quote?.tagName).toBe('BUTTON');
    expect(quote?.parentElement?.classList.contains('min-w-0')).toBe(true);
    expect(container?.querySelector('button[aria-expanded]')).toBeNull();
    const comment = container?.querySelector(
      '[aria-label="messages.editQuotedComment"] span',
    );
    expect(comment?.textContent).toBe(
      'Explain this in detail.\nKeep the entire comment visible.',
    );
    expect(comment?.classList.contains('whitespace-pre-wrap')).toBe(true);
    expect(container?.querySelector('textarea')?.value).toBe('');
  });

  it.each([
    [false, false],
    [false, true],
    [true, false],
  ])(
    'finishes editing without sending with streaming %s and composition %s',
    (streaming, composing) => {
      chatState.pendingQuotedComments = [
        {
          quote: 'Original reply',
          contextBefore: '',
          contextAfter: '',
          comment: 'Explain.',
        },
      ];
      const { onSubmit } = renderQuotedInput('', streaming);
      act(() =>
        container
          ?.querySelector<HTMLButtonElement>(
            '[aria-label="messages.editQuotedComment"]',
          )
          ?.click(),
      );
      const event = new KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(event, 'isComposing', { value: composing });
      act(() =>
        container
          ?.querySelector('textarea[name="quoted-comment"]')
          ?.dispatchEvent(event),
      );
      expect(event.defaultPrevented).toBe(true);
      expect(onSubmit).not.toHaveBeenCalled();
      expect(
        container?.querySelector('textarea[name="quoted-comment"]') !== null,
      ).toBe(composing);
    },
  );

  it('recalls structured quoted comments with prompt history and restores the unsent draft', () => {
    const currentQuotes = [
      {
        quote: 'Current quote',
        contextBefore: '',
        contextAfter: '',
        comment: 'Current comment',
      },
    ];
    const previousQuotes = [
      {
        quote: 'Previous quote',
        contextBefore: '',
        contextAfter: '',
        comment: 'Previous comment',
      },
    ];
    chatState.pendingQuotedComments = currentQuotes;
    chatState.messages = [
      { id: 'old', role: 'user', content: '', quotedComments: previousQuotes },
    ];
    const { onChange } = renderQuotedInput('Unsent draft');
    const textarea = container?.querySelector('textarea');
    act(() => {
      textarea?.setSelectionRange(0, 0);
      textarea?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }),
      );
    });
    expect(onChange).toHaveBeenLastCalledWith('');
    expect(chatState.setQuotedComments).toHaveBeenLastCalledWith(
      'thread-test',
      previousQuotes,
    );
    act(() => {
      textarea?.setSelectionRange(textarea.value.length, textarea.value.length);
      textarea?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      );
    });
    expect(onChange).toHaveBeenLastCalledWith('Unsent draft');
    expect(chatState.setQuotedComments).toHaveBeenLastCalledWith(
      'thread-test',
      currentQuotes.map((comment, index) => ({
        ...comment,
        draftId: `draft-${index}`,
      })),
    );
  });

  it('focuses a requested composer without scrolling its layout ancestors', () => {
    panelState.focusChatInputRequest = { threadId: 'thread-test', nonce: 1 };
    const focus = vi.spyOn(HTMLTextAreaElement.prototype, 'focus');
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() =>
      root?.render(
        <ChatSessionProvider
          value={{
            threadId: 'thread-test',
            canvasId: 'canvas-test',
            ownerCanvasId: 'canvas-test',
            conversationView: null,
          }}
        >
          <ChatInput
            value=""
            onChange={vi.fn()}
            onSubmit={vi.fn()}
            onStop={vi.fn()}
            mode="ask"
          />
        </ChatSessionProvider>,
      ),
    );

    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  });

  it('stops a running turn without submitting the preserved draft', () => {
    const onStop = vi.fn();
    const onSubmit = vi.fn();

    function Harness() {
      const [value, setValue] = useState('Keep this draft');
      const [isStreaming, setIsStreaming] = useState(true);

      return (
        <ChatInput
          value={value}
          onChange={setValue}
          onSubmit={onSubmit}
          onStop={() => {
            onStop();
            setIsStreaming(false);
          }}
          isStreaming={isStreaming}
          mode="ask"
        />
      );
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() =>
      root?.render(
        <ChatSessionProvider
          value={{
            threadId: 'thread-test',
            canvasId: 'canvas-test',
            ownerCanvasId: 'canvas-test',
            conversationView: null,
          }}
        >
          <Harness />
        </ChatSessionProvider>,
      ),
    );

    const stopButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="chat.stop"]',
    );
    expect(stopButton).not.toBeNull();

    act(() => {
      stopButton?.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
    });

    expect(onStop).toHaveBeenCalledOnce();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(container.querySelector('textarea')?.value).toBe('Keep this draft');
  });

  it('places the unified source display before the textarea, not beside Send', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() =>
      root?.render(
        <ChatSessionProvider
          value={{
            threadId: 'thread-test',
            canvasId: 'canvas-test',
            ownerCanvasId: 'canvas-test',
            conversationView: null,
          }}
        >
          <ChatInput
            value=""
            onChange={vi.fn()}
            onSubmit={vi.fn()}
            onStop={vi.fn()}
            mode="ask"
            adjacentNodeSourceId="node-adjacent"
          />
        </ChatSessionProvider>,
      ),
    );

    const sources = container.querySelector('[data-chat-context-sources]');
    const textarea = container.querySelector('textarea');
    expect(sources?.getAttribute('data-adjacent-node')).toBe('node-adjacent');
    expect(
      sources?.parentElement?.hasAttribute('data-chat-input-surface'),
    ).toBe(true);
    expect(sources?.nextElementSibling?.contains(textarea)).toBe(true);
    expect(textarea?.classList.contains('placeholder:text-fg-muted')).toBe(
      true,
    );
    const send = container.querySelector('[aria-label="chat.send"]');
    expect(send?.classList.contains('size-7')).toBe(true);
    expect(
      container.querySelectorAll('[data-chat-context-sources]'),
    ).toHaveLength(1);
  });

  it('updates a Chinese IME composition without submitting it', () => {
    const onSubmit = vi.fn();

    function Harness() {
      const [value, setValue] = useState('');
      return (
        <ChatInput
          value={value}
          onChange={setValue}
          onSubmit={onSubmit}
          onStop={vi.fn()}
          mode="ask"
        />
      );
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() =>
      root?.render(
        <ChatSessionProvider
          value={{
            threadId: 'thread-test',
            canvasId: 'canvas-test',
            ownerCanvasId: 'canvas-test',
            conversationView: null,
          }}
        >
          <Harness />
        </ChatSessionProvider>,
      ),
    );

    const textarea = container.querySelector('textarea');
    expect(textarea).not.toBeNull();

    act(() => {
      const valueSetter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )?.set;
      valueSetter?.call(textarea, '你');
      const input = new InputEvent('input', {
        bubbles: true,
        data: '你',
        inputType: 'insertCompositionText',
      });
      Object.defineProperty(input, 'isComposing', { value: true });
      textarea?.dispatchEvent(input);

      const enter = new KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(enter, 'isComposing', { value: true });
      textarea?.dispatchEvent(enter);
    });

    expect(textarea?.value).toBe('你');
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('does not synchronously measure layout while the draft changes', () => {
    const getComputedStyle = vi.spyOn(window, 'getComputedStyle');

    function Harness() {
      const [value, setValue] = useState('');
      return (
        <ChatInput
          value={value}
          onChange={setValue}
          onSubmit={vi.fn()}
          onStop={vi.fn()}
          mode="ask"
        />
      );
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() =>
      root?.render(
        <ChatSessionProvider
          value={{
            threadId: 'thread-test',
            canvasId: 'canvas-test',
            ownerCanvasId: 'canvas-test',
            conversationView: null,
          }}
        >
          <Harness />
        </ChatSessionProvider>,
      ),
    );

    const textarea = container.querySelector('textarea');
    act(() => {
      const valueSetter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )?.set;
      valueSetter?.call(textarea, 'a');
      textarea?.dispatchEvent(new Event('input', { bubbles: true }));
      valueSetter?.call(textarea, 'ab');
      textarea?.dispatchEvent(new Event('input', { bubbles: true }));
    });

    expect(getComputedStyle).not.toHaveBeenCalled();
  });

  it('uses 16px mobile typography class to prevent iOS Safari focus auto-zoom while preserving desktop text-sm', () => {
    renderQuotedInput();
    const textarea = container?.querySelector('textarea');
    expect(textarea?.classList.contains('text-sm')).toBe(true);
    expect(textarea?.classList.contains('max-md:text-base')).toBe(true);
  });

  it('attaches dropped Space nodes to the composer via HTML5 drag-drop and pointer-drop, skipping the anchor node', () => {
    canvasMockState.canvasId = 'canvas-test';
    canvasMockState.nodes = [
      { id: 'node-anchor', type: 'question', data: { label: 'Anchor Agent' } },
      { id: 'node-spec', type: 'note', data: { label: 'Architecture Spec' } },
      { id: 'node-data', type: 'data', data: { label: 'Config Data' } },
    ];
    chatState.pendingAttachments = [];
    chatState.addPendingAttachment.mockReset();

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() =>
      root?.render(
        <ChatSessionProvider
          value={{
            threadId: 'thread-test',
            canvasId: 'canvas-test',
            ownerCanvasId: 'canvas-test',
            conversationView: {
              presentationAnchor: {
                canvasId: 'canvas-test',
                nodeId: 'node-anchor',
              },
              conversationOwner: {
                canvasId: 'canvas-test',
                nodeId: 'node-anchor',
                threadId: 'thread-test',
              },
            },
          }}
        >
          <ChatInput
            value=""
            onChange={vi.fn()}
            onSubmit={vi.fn()}
            onStop={vi.fn()}
            mode="ask"
          />
        </ChatSessionProvider>,
      ),
    );

    const surface = container.querySelector<HTMLElement>(
      '[data-chat-input-surface]',
    );
    expect(surface).not.toBeNull();

    const payload = JSON.stringify({
      canvasId: 'canvas-test',
      nodeIds: ['node-anchor', 'node-spec'],
    });
    const dropEvent = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(dropEvent, 'dataTransfer', {
      value: {
        types: [HUABU_CHAT_NODES_MIME],
        getData: (type: string) =>
          type === HUABU_CHAT_NODES_MIME ? payload : '',
      },
    });
    act(() => {
      surface?.dispatchEvent(dropEvent);
    });

    expect(chatState.addPendingAttachment).toHaveBeenCalledExactlyOnceWith(
      'thread-test',
      {
        type: 'text',
        source: 'selection',
        originNodeId: 'node-spec',
        label: 'Architecture Spec',
      },
    );

    const originalElementFromPoint = document.elementFromPoint;
    document.elementFromPoint = vi.fn(() => surface);
    try {
      act(() => {
        expect(
          dropNodesOnChatAtPoint({ clientX: 20, clientY: 20 }, 'canvas-test', [
            'node-data',
          ]),
        ).toBe(true);
      });
      expect(chatState.addPendingAttachment).toHaveBeenLastCalledWith(
        'thread-test',
        {
          type: 'text',
          source: 'selection',
          originNodeId: 'node-data',
          label: 'Config Data',
        },
      );
    } finally {
      document.elementFromPoint = originalElementFromPoint;
      canvasMockState.canvasId = null;
      canvasMockState.nodes = [];
    }
  });
});
