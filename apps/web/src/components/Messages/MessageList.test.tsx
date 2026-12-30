// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MessageList } from './MessageList';

import type { ChatHistoryPage } from '@/store/chatHistoryCache';
import type { ChatMessage } from '@/store/chatTypes';
import type { ScrollSeekConfiguration } from 'react-virtuoso';

const virtual = vi.hoisted(() => ({
  jump: vi.fn(),
  props: {} as Record<string, unknown>,
}));
vi.mock('react-virtuoso', async () => {
  const { useImperativeHandle } = await import('react');
  return {
    Virtuoso: (props: {
      ref: React.Ref<unknown>;
      data: string[];
      itemContent: (index: number, id: string) => React.ReactNode;
      firstItemIndex: number;
    }) => {
      virtual.props = props;
      useImperativeHandle(props.ref, () => ({ scrollToIndex: virtual.jump }));
      return props.data.map((id, index) => (
        <div key={id}>
          {props.itemContent(props.firstItemIndex + index, id)}
        </div>
      ));
    },
  };
});
vi.mock('./AIMessage', () => ({
  AIMessage: ({
    messageId,
    isStreaming,
    enableComments,
    endStatus,
    renderMermaid,
  }: {
    messageId: string;
    isStreaming: boolean;
    enableComments: boolean;
    endStatus?: string;
    renderMermaid: boolean;
  }) => (
    <div
      data-assistant={messageId}
      data-streaming={isStreaming}
      data-comments={enableComments}
      data-end-status={endStatus}
      data-mermaid={renderMermaid}
    />
  ),
}));
vi.mock('./UserMessage', () => ({
  UserMessage: ({
    content,
    isFirst,
    inputKind,
  }: {
    content: string;
    isFirst: boolean;
    inputKind?: string;
  }) => (
    <div data-user data-first={isFirst} data-input-kind={inputKind}>
      {content}
    </div>
  ),
}));
vi.mock('../Common/Button', () => ({
  Button: ({
    children,
    onClick,
    disabled,
    title,
    'aria-label': label,
  }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button onClick={onClick} disabled={disabled} aria-label={label ?? title}>
      {children}
    </button>
  ),
}));
vi.mock('../Common/Loading', () => ({
  Loading: ({ variant }: { variant?: string }) => (
    <div
      data-loading
      data-loading-spinner={variant === 'spinner' ? '' : undefined}
    />
  ),
}));
vi.mock('../Common/ThinkingIndicator', () => ({
  ThinkingIndicator: () => <div data-thinking />,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const messages: ChatMessage[] = [
  { id: 'user', role: 'user', content: 'Hello', inputKind: 'ink-intent' },
  {
    id: 'assistant',
    role: 'assistant',
    segments: [{ kind: 'text', text: 'Answer' }],
  },
];
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) =>
    setTimeout(() => fn(0), 16),
  );
  vi.stubGlobal('cancelAnimationFrame', clearTimeout);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(500);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  virtual.jump.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function render(
  props: Partial<React.ComponentProps<typeof MessageList>> = {},
  elapsedMs = 600,
) {
  act(() =>
    root.render(
      <MessageList messages={messages} isLoading={false} {...props} />,
    ),
  );
  act(() => vi.advanceTimersByTime(elapsedMs));
}

function mockResizeObserver() {
  const observers = new Map<Element, () => void>();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: Element) {
        const resize = () =>
          this.callback(
            [
              {
                target,
                contentRect: target.getBoundingClientRect(),
                borderBoxSize: [],
                contentBoxSize: [],
                devicePixelContentBoxSize: [],
              },
            ],
            this,
          );
        observers.set(target, resize);
        resize();
      }
      disconnect() {
        observers.clear();
      }
      unobserve(target: Element) {
        observers.delete(target);
      }
    },
  );
  return observers;
}

describe('automatic viewport fill', () => {
  beforeEach(() => {
    mockResizeObserver();
  });

  function measure() {
    act(() => {
      (virtual.props.totalListHeightChanged as (height: number) => void)(240);
    });
    act(() => vi.advanceTimersByTime(600));
  }

  it('measures the internal scrollbar gutter and refreshes it on activation', () => {
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(400);
    const clientWidth = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockReturnValue(392);
    render();
    const scroller = container.querySelector<HTMLElement>('[role="log"]');
    expect(scroller?.style.getPropertyValue('--chat-scrollbar-width')).toBe(
      '8px',
    );

    render({ isActive: false });
    clientWidth.mockReturnValue(400);
    render({ isActive: true });
    expect(scroller?.style.getPropertyValue('--chat-scrollbar-width')).toBe(
      '0px',
    );
  });

  it('fills a measured short viewport without enabling output following', () => {
    const load = vi.fn();
    render({ hasOlderHistory: true, onLoadOlderHistory: load });
    measure();
    expect(load).toHaveBeenCalledOnce();
    expect(virtual.props.followOutput).toBe(false);
  });

  it.each(['pointerup', 'pointercancel', 'blur'])(
    'resumes a fill deferred by a held pointer after %s',
    (event) => {
      const load = vi.fn();
      render({ hasOlderHistory: true, onLoadOlderHistory: load });
      const scroller = container.querySelector('[data-chat-thread-root]');
      if (!scroller) throw new Error('Missing scroller');
      act(() => {
        scroller.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      });
      measure();
      expect(load).not.toHaveBeenCalled();
      virtual.jump.mockClear();
      act(() => window.dispatchEvent(new Event(event)));
      act(() => vi.advanceTimersByTime(600));
      expect(load).toHaveBeenCalledOnce();
      expect(virtual.jump).not.toHaveBeenCalled();
      act(() => window.dispatchEvent(new Event(event)));
      act(() => vi.advanceTimersByTime(600));
      expect(load).toHaveBeenCalledOnce();
    },
  );

  it.each<Partial<React.ComponentProps<typeof MessageList>>>([
    { isActive: false },
    { isHistoryReady: false },
    { isHistoryLoading: true },
    { isLoading: true },
    { isLoadingOlderHistory: true },
    { olderHistoryError: 'Offline' },
    { historyPageError: 'Refill failed' },
    { hasOlderHistory: false },
    { historyPages: [{ limit: 3, messageIds: ['missing'], loaded: false }] },
  ])('does not fill an unavailable or unsettled view: %j', (props) => {
    const load = vi.fn();
    render({ hasOlderHistory: true, onLoadOlderHistory: load, ...props });
    measure();
    expect(load).not.toHaveBeenCalled();
  });

  it('does not fill an already scrollable viewport', () => {
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(
      1000,
    );
    const load = vi.fn();
    render({ hasOlderHistory: true, onLoadOlderHistory: load });
    measure();
    expect(load).not.toHaveBeenCalled();
  });

  it('cancels the fill-to-latest request when the reader takes control', () => {
    const load = vi.fn();
    render({ hasOlderHistory: true, onLoadOlderHistory: load });
    measure();
    render({
      hasOlderHistory: true,
      onLoadOlderHistory: load,
      isLoadingOlderHistory: true,
    });
    act(() =>
      container
        .querySelector('[data-chat-thread-root]')
        ?.dispatchEvent(
          new WheelEvent('wheel', { bubbles: true, deltaY: -10 }),
        ),
    );
    virtual.jump.mockClear();
    render({
      hasOlderHistory: false,
      onLoadOlderHistory: load,
      messages: [
        {
          id: 'older',
          role: 'user',
          content: 'Earlier question',
          historyTurnId: 'earlier',
        },
        ...messages,
      ],
    });
    expect(virtual.jump).not.toHaveBeenCalled();
  });
});

describe('manual virtual chat', () => {
  it('preserves the bottom on viewport resize without following later row growth', async () => {
    const { readChatViewport, forgetPreviewScrollPosition } =
      await import('@/store/previewWorkspace/scrollMemory');
    const viewKey = 'chat:resize:passive';
    const observers = mockResizeObserver();
    let height = 500;
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(
      () => height,
    );
    render({ viewKey });
    const scroller = container.querySelector<HTMLElement>('[role="log"]');
    const row = container.querySelector<HTMLElement>(
      '[data-chat-message-id="assistant"]',
    );
    if (!scroller || !row) throw new Error('Missing chat viewport');
    let content = 1000;
    let top = 500;
    Object.defineProperties(scroller, {
      scrollHeight: { get: () => content },
      scrollTop: {
        get: () => top,
        set: (value: number) => {
          top = Math.min(value, content - height);
        },
      },
    });
    row.getBoundingClientRect = () => new DOMRect(0, -top, 320, content);
    height = 400;
    act(() => observers.get(scroller)?.());
    expect(top).toBe(600);
    act(() => scroller.dispatchEvent(new Event('scroll')));
    expect(readChatViewport(viewKey)?.atBottom).toBe(true);
    content += 200;
    act(() => observers.get(row)?.());
    expect(top).toBe(600);
    expect(readChatViewport(viewKey)?.atBottom).toBe(false);
    forgetPreviewScrollPosition(viewKey);
  });

  it('navigates to the current question while continuous output keeps restarting placement', () => {
    render({ messages: [] });
    const scroller = container.querySelector<HTMLElement>('[role="log"]');
    if (!scroller) throw new Error('Missing scroller');
    for (let i = 1; i <= 8; i++) {
      render(
        {
          isLoading: true,
          messages: [
            messages[0],
            {
              id: 'assistant',
              role: 'assistant',
              segments: [{ kind: 'text', text: 'line\n'.repeat(i) }],
            },
          ],
        },
        40,
      );
      const answer = scroller.querySelector<HTMLElement>(
        '[data-chat-message-id="assistant"]',
      );
      if (!answer) throw new Error('Missing answer');
      answer.getBoundingClientRect = () =>
        new DOMRect(0, -i * 20, 300, 500 + i * 20);
      act(() => scroller.dispatchEvent(new Event('scroll')));
    }
    expect(virtual.jump).toHaveBeenLastCalledWith(
      expect.objectContaining({ align: 'end' }),
    );
    const up = container.querySelector<HTMLButtonElement>(
      '[aria-label="chat.previousQuestion"]',
    );
    expect(up).not.toBeNull();
    act(() => up?.click());
    expect(virtual.jump).toHaveBeenLastCalledWith(
      expect.objectContaining({ index: 0, align: 'start' }),
    );
  });

  it('restores the visible block after earlier content in the same message grows', async () => {
    const { captureMessageListScrollAnchor, messageAnchorDelta } =
      await import('@/store/previewWorkspace/scrollMemory');
    const viewport = document.createElement('div');
    const row = document.createElement('div');
    row.dataset.chatMessageId = 'answer';
    row.getBoundingClientRect = () => new DOMRect(0, -350, 300, 900);
    const code = document.createElement('section');
    code.dataset.cvBlock = '0:128';
    code.getBoundingClientRect = () => new DOMRect(0, -80, 300, 520);
    row.append(code);
    viewport.append(row);
    const saved = captureMessageListScrollAnchor(viewport);
    if (!saved) throw new Error('No reading bookmark');
    code.getBoundingClientRect = () => new DOMRect(0, -20, 300, 520);
    expect(messageAnchorDelta(row, 0, saved)).toBe(60);
    code.remove();
    expect(messageAnchorDelta(row, 0, saved)).toBe(0);
  });

  it('restores a matching block when widening makes the old row offset unreachable', async () => {
    const { rememberMessageListScrollAnchor, forgetPreviewScrollPosition } =
      await import('@/store/previewWorkspace/scrollMemory');
    const viewKey = 'chat:canvas-1:wider';
    rememberMessageListScrollAnchor(document.createElement('div'), viewKey, {
      messageId: 'assistant',
      offsetTop: -800,
      source: { block: '0:128', offsetTop: -40 },
    });
    render({ viewKey }, 0);
    const scroller = container.querySelector<HTMLElement>(
      '[data-chat-thread-root]',
    );
    const row = container.querySelector<HTMLElement>(
      '[data-chat-message-id="assistant"]',
    );
    if (!scroller || !row) throw new Error('Missing message viewport');
    row.getBoundingClientRect = () =>
      new DOMRect(0, -scroller.scrollTop, 900, 400);
    const code = document.createElement('section');
    code.dataset.cvBlock = '0:128';
    code.getBoundingClientRect = () =>
      new DOMRect(0, 200 - scroller.scrollTop, 900, 180);
    row.append(code);
    act(() => vi.advanceTimersByTime(600));
    expect(code.getBoundingClientRect().top).toBe(-40);
    forgetPreviewScrollPosition(viewKey);
  });

  it('reports the latest end only after hydration and placement, and clears it when hidden', () => {
    const onLatestVisibleChange = vi.fn();
    render({ onLatestVisibleChange, isHistoryReady: false });
    expect(onLatestVisibleChange).toHaveBeenLastCalledWith(false);
    render({ onLatestVisibleChange });
    expect(onLatestVisibleChange).toHaveBeenLastCalledWith(true);
    const scroller = container.querySelector<HTMLElement>(
      '[data-chat-thread-root]',
    );
    if (!scroller) throw new Error('Missing scroller');
    Object.defineProperty(scroller, 'scrollHeight', { value: 2000 });
    act(() => {
      scroller.scrollTop = 500;
      scroller.dispatchEvent(new Event('scroll'));
    });
    expect(onLatestVisibleChange).toHaveBeenLastCalledWith(false);
    act(() => {
      scroller.scrollTop = 1500;
      scroller.dispatchEvent(new Event('scroll'));
    });
    expect(onLatestVisibleChange).toHaveBeenLastCalledWith(true);
    render({ onLatestVisibleChange, isActive: false });
    expect(onLatestVisibleChange).toHaveBeenLastCalledWith(false);
  });

  it('does not acknowledge the latest end while its body is a refill placeholder', () => {
    const onLatestVisibleChange = vi.fn();
    render({
      onLatestVisibleChange,
      messages: [],
      historyPages: [{ limit: 3, messageIds: ['missing-tail'], loaded: false }],
    });
    expect(onLatestVisibleChange).toHaveBeenLastCalledWith(false);
  });

  it('keeps the return control stable between separate show and hide thresholds', () => {
    render();
    const scroller = container.querySelector<HTMLElement>(
      '[data-chat-thread-root]',
    );
    if (!scroller) throw new Error('Missing scroller');
    Object.defineProperty(scroller, 'scrollHeight', { value: 2000 });
    const button = () =>
      container.querySelector('[aria-label="chat.backToBottom"]');
    const scrollToGap = (gap: number) =>
      act(() => {
        scroller.scrollTop = 1500 - gap;
        scroller.dispatchEvent(new Event('scroll'));
      });
    for (const gap of [0, 51, 160]) {
      scrollToGap(gap);
      expect(button()).toBeNull();
    }
    scrollToGap(161);
    const visible = button();
    expect(visible).not.toBeNull();
    expect(visible?.textContent).toBe('');
    expect(visible?.querySelector('svg')).not.toBeNull();
    for (const gap of [159, 100, 51, 160]) {
      scrollToGap(gap);
      expect(button()).toBe(visible);
    }
    scrollToGap(50);
    expect(button()).toBeNull();
    scrollToGap(100);
    expect(button()).toBeNull();
  });

  it('keeps the measured outer height when a body is evicted repeatedly', () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 0, 300, 480),
    );
    const page = { messageIds: ['assistant'], limit: 3, loaded: true };
    render({ historyPages: [page] });
    for (let count = 0; count < 2; count++) {
      render({ messages: [], historyPages: [{ ...page, loaded: false }] });
      const row = container.querySelector<HTMLElement>(
        '[data-chat-message-id="assistant"]',
      );
      expect(row?.style.height).toBe('480px');
      expect(row?.hasAttribute('data-chat-row-loading')).toBe(true);
      render({ historyPages: [page] });
    }
  });

  it('defers passing-page refills while seeking and keeps loading through target refill', () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 0, 300, 480),
    );
    const page = {
      messageIds: ['older'],
      before: 'cursor',
      limit: 3,
      loaded: false,
    };
    const load = vi.fn();
    render({ historyPages: [page], onLoadHistoryPage: load });
    act(() =>
      container
        .querySelector('[data-chat-thread-root]')
        ?.dispatchEvent(new Event('pointerdown', { bubbles: true })),
    );
    const range = { startIndex: 1_000_000, endIndex: 1_000_000 };
    const scroller = container.querySelector<HTMLElement>(
      '[data-chat-thread-root]',
    );
    act(() => {
      if (!scroller) throw new Error('Missing scroller');
      scroller.scrollTop = 1000;
      scroller.dispatchEvent(new Event('scroll'));
    });
    const config = virtual.props
      .scrollSeekConfiguration as ScrollSeekConfiguration;
    expect(config.enter(200, range)).toBe(false);
    act(() => {
      expect(config.enter(1200, range)).toBe(true);
    });
    act(() =>
      (virtual.props.rangeChanged as (next: typeof range) => void)(range),
    );
    expect(load).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-chat-scroll-loading]'),
    ).not.toBeNull();
    act(() => {
      expect(config.exit(0, range)).toBe(true);
    });
    expect(load).toHaveBeenCalledWith(page);
    act(() => vi.advanceTimersByTime(600));
    expect(
      container.querySelector('[data-chat-scroll-loading]'),
    ).not.toBeNull();
    render({
      messages: [{ id: 'older', role: 'user', content: 'Loaded' }, ...messages],
      historyPages: [{ ...page, loaded: true }],
      onLoadHistoryPage: load,
    });
    expect(container.querySelector('[data-chat-scroll-loading]')).toBeNull();
  });

  it('keeps cached rows mounted at high velocity without a viewport jump', () => {
    render();
    act(() =>
      container
        .querySelector('[data-chat-thread-root]')
        ?.dispatchEvent(new Event('pointerdown', { bubbles: true })),
    );
    const config = virtual.props
      .scrollSeekConfiguration as ScrollSeekConfiguration;
    act(() => {
      expect(
        config.enter(1200, { startIndex: 1_000_000, endIndex: 1_000_001 }),
      ).toBe(false);
    });
    expect(container.querySelector('[data-chat-loading-indicator]')).toBeNull();
  });

  it.each([-400, 600])(
    'releases whole-viewport loading while only overscan at %spx remains missing',
    (top) => {
      vi.spyOn(
        HTMLElement.prototype,
        'getBoundingClientRect',
      ).mockImplementation(function (this: HTMLElement) {
        return this.dataset.chatMessageId === 'older'
          ? new DOMRect(0, top, 300, 300)
          : new DOMRect(0, 0, 300, 480);
      });
      const page = {
        messageIds: ['older'],
        before: 'cursor',
        limit: 3,
        loaded: false,
      };
      const load = vi.fn();
      render({ historyPages: [page], onLoadHistoryPage: load });
      const scroller = container.querySelector<HTMLElement>(
        '[data-chat-thread-root]',
      );
      act(() => {
        if (!scroller) throw new Error('Missing scroller');
        scroller.dispatchEvent(new Event('pointerdown', { bubbles: true }));
        scroller.scrollTop = 1000;
        scroller.dispatchEvent(new Event('scroll'));
        (
          virtual.props.rangeChanged as (range: {
            startIndex: number;
            endIndex: number;
          }) => void
        )({ startIndex: 1_000_000, endIndex: 1_000_002 });
      });
      expect(
        container.querySelector('[data-chat-scroll-loading]'),
      ).not.toBeNull();
      expect(load).toHaveBeenCalledWith(page);
      act(() => vi.advanceTimersByTime(600));
      expect(container.querySelector('[data-chat-scroll-loading]')).toBeNull();
      expect(
        container.querySelector(
          '[data-chat-message-id="older"][aria-busy=true]',
        ),
      ).not.toBeNull();
      expect(container.querySelectorAll('[data-loading-spinner]')).toHaveLength(
        0,
      );
    },
  );

  it('opens at latest once without following unsolicited output', () => {
    render();
    expect(virtual.jump).toHaveBeenCalledWith(
      expect.objectContaining({ index: 1, align: 'end' }),
    );
    expect(virtual.props.followOutput).toBe(false);
    virtual.jump.mockClear();
    render({
      messages: [
        ...messages,
        {
          id: 'next',
          role: 'assistant',
          segments: [{ kind: 'text', text: 'Next' }],
        },
      ],
      isLoading: true,
    });

    render({ messages: [...messages] });
    expect(virtual.jump).not.toHaveBeenCalled();
  });

  it('follows a manual retry with the same message ID but not a refresh of the failed attempt', () => {
    const failed = {
      id: 'stable',
      role: 'user' as const,
      content: 'Next',
      requestId: 'original',
      delivery: 'undelivered' as const,
    };
    render({ messages: [...messages, failed] });
    virtual.jump.mockClear();
    render({ messages: [...messages, { ...failed }] });
    expect(virtual.jump).not.toHaveBeenCalled();
    render({
      messages: [
        ...messages,
        { ...failed, requestId: 'replacement', delivery: 'confirming' },
      ],
      isLoading: true,
    });
    expect(virtual.jump).toHaveBeenCalledWith(
      expect.objectContaining({ index: 2, align: 'end' }),
    );
  });

  it('follows a new local send at bottom and stops immediately on upward input', () => {
    render();
    virtual.jump.mockClear();
    const sent: ChatMessage[] = [
      ...messages,
      { id: 'send', role: 'user', content: 'Next' },
    ];
    render({ messages: sent, isLoading: true });
    expect(virtual.jump).toHaveBeenCalledWith(
      expect.objectContaining({ index: 2, align: 'end' }),
    );
    act(() =>
      container
        .querySelector('[data-chat-thread-root]')
        ?.dispatchEvent(
          new WheelEvent('wheel', { bubbles: true, deltaY: -100 }),
        ),
    );
    virtual.jump.mockClear();
    render({
      messages: [
        ...sent,
        {
          id: 'response',
          role: 'assistant',
          segments: [{ kind: 'text', text: 'Answer' }],
        },
      ],
      isLoading: true,
    });
    expect(virtual.jump).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'keeps delayed waiting visible only while following (scroll up: %s)',
    (scrollUp) => {
      const observers = mockResizeObserver();
      render();
      const scroller = container.querySelector<HTMLElement>(
        '[data-chat-thread-root]',
      );
      if (!scroller) throw new Error('Missing chat scroller');
      const status = () => container.querySelector('[role="status"]');
      Object.defineProperty(scroller, 'scrollHeight', {
        get: () => (status() ? 1040 : 1000),
      });
      scroller.scrollTop = 500;
      render(
        {
          messages: [
            ...messages,
            {
              id: 'send',
              role: 'user',
              content: 'Next',
              sendingSince: Date.now(),
            },
          ],
          isLoading: true,
        },
        299,
      );
      if (scrollUp) {
        act(() => {
          scroller.dispatchEvent(
            new WheelEvent('wheel', { bubbles: true, deltaY: -100 }),
          );
        });
        scroller.scrollTop = 300;
      }
      const before = scroller.scrollTop;
      act(() => vi.advanceTimersByTime(1));
      expect(status()).not.toBeNull();
      act(() => {
        for (const [element, resize] of observers)
          if (element !== scroller && element.contains(status())) resize();
        vi.advanceTimersByTime(100);
      });
      expect(scroller.scrollTop).toBe(scrollUp ? before : 1040);
    },
  );

  it('does not follow a new local send while reading history', () => {
    render();
    const scroller = container.querySelector<HTMLElement>(
      '[data-chat-thread-root]',
    );
    if (!scroller) throw new Error('Missing scroller');
    Object.defineProperty(scroller, 'scrollHeight', {
      configurable: true,
      value: 2000,
    });
    act(() => scroller.dispatchEvent(new Event('scroll')));
    virtual.jump.mockClear();
    render({
      messages: [...messages, { id: 'send', role: 'user', content: 'Next' }],
      isLoading: true,
    });
    expect(virtual.jump).not.toHaveBeenCalled();
  });
  it('follows the first send in an empty hydrated thread', () => {
    render({ messages: [] });
    virtual.jump.mockClear();
    render({
      messages: [{ id: 'first', role: 'user', content: 'First' }],
      isLoading: true,
    });
    expect(virtual.jump).toHaveBeenCalledWith(
      expect.objectContaining({ index: 0, align: 'end' }),
    );
  });

  it.each([false, true])(
    'carries following across Steer hydration unless the reader scrolls up (scroll: %s)',
    (scroll) => {
      render();
      const sent: ChatMessage[] = [
        ...messages,
        { id: 'a', role: 'user', content: 'A' },
      ];
      render({ messages: sent });
      render({ messages: sent, steerRequestId: 'b' });
      render({
        messages: sent,
        steerRequestId: 'b',
        isHistoryReady: false,
        isHistoryLoading: true,
      });
      if (scroll)
        act(() => {
          container
            .querySelector('[data-chat-thread-root]')
            ?.dispatchEvent(
              new WheelEvent('wheel', { bubbles: true, deltaY: -100 }),
            );
        });
      const hydrated: ChatMessage[] = [
        ...sent,
        {
          id: 'b:0',
          role: 'user',
          content: 'B',
          historyTurnId: 'b',
          historyTurnActive: true,
          requestId: 'b',
        },
      ];
      render({ messages: hydrated });
      virtual.jump.mockClear();
      render({
        messages: [
          ...hydrated,
          { id: 'answer', role: 'assistant', segments: [] },
        ],
      });
      expect(virtual.jump).toHaveBeenCalledTimes(scroll ? 0 : 1);
    },
  );

  it('does not enable follow for an active turn arriving through hydration', () => {
    render({ messages: [], isHistoryLoading: true, isHistoryReady: false });
    const hydrated: ChatMessage[] = [
      {
        id: 'hydrated',
        historyTurnId: 'turn',
        historyTurnActive: true,
        role: 'user',
        content: 'Existing send',
      },
    ];
    render({ messages: hydrated, isHistoryReady: true });
    virtual.jump.mockClear();
    render({
      messages: [
        ...hydrated,
        {
          id: 'response',
          role: 'assistant',
          segments: [{ kind: 'text', text: 'Output' }],
        },
      ],
      isLoading: true,
    });
    expect(virtual.jump).not.toHaveBeenCalled();
  });

  it('does not position failed or pending hydration', () => {
    render({ isHistoryLoading: true, isHistoryReady: false });
    render({ isHistoryLoading: false, isHistoryReady: false });
    expect(virtual.jump).not.toHaveBeenCalled();
    render({ isHistoryReady: true });
    expect(virtual.jump).toHaveBeenCalledTimes(1);
  });

  it('honors one explicit last-user request', () => {
    render({ openPosition: 'last-user', openPositionRequestNonce: 1 });
    expect(virtual.jump).toHaveBeenCalledWith(
      expect.objectContaining({ index: 0, align: 'start' }),
    );
    virtual.jump.mockClear();
    render({ openPosition: 'last-user', openPositionRequestNonce: 1 });
    expect(virtual.jump).not.toHaveBeenCalled();
  });

  it('opens on a turn, marks its first message for a moment, and reads back for one not loaded yet', () => {
    const turns: ChatMessage[] = [
      {
        id: 'local-first',
        role: 'user',
        content: 'First',
        historyTurnId: 'turn-1',
      },
      {
        id: 'turn-1:1',
        role: 'assistant',
        segments: [{ kind: 'text', text: 'One' }],
        historyTurnId: 'turn-1',
      },
      {
        id: 'turn-2:0',
        role: 'user',
        content: 'Second',
        historyTurnId: 'turn-2',
      },
    ];
    const marked = () =>
      [...container.querySelectorAll('[data-chat-opened-turn]')].map((row) =>
        row.getAttribute('data-chat-message-id'),
      );

    // Loaded: straight to the turn's first message.
    render({
      messages: turns,
      openTurn: 'turn-1',
      openPositionRequestNonce: 1,
    });
    expect(virtual.jump).toHaveBeenLastCalledWith(
      expect.objectContaining({ index: 0, align: 'start' }),
    );
    expect(marked()).toEqual(['local-first']);
    act(() => vi.advanceTimersByTime(3000));
    expect(marked()).toEqual([]);

    // Not loaded: the list opens at the end and reads older history until
    // the turn shows, then goes to it.
    const load = vi.fn();
    const later = turns.slice(2);
    virtual.jump.mockClear();
    render({
      messages: later,
      openTurn: 'turn-1',
      openPositionRequestNonce: 2,
      hasOlderHistory: true,
      onLoadOlderHistory: load,
    });
    expect(virtual.jump).toHaveBeenLastCalledWith(
      expect.objectContaining({ align: 'end' }),
    );
    expect(load).toHaveBeenCalled();
    expect(marked()).toEqual([]);
    render({
      messages: turns,
      openTurn: 'turn-1',
      openPositionRequestNonce: 2,
      hasOlderHistory: false,
      onLoadOlderHistory: load,
    });
    expect(virtual.jump).toHaveBeenLastCalledWith(
      expect.objectContaining({ align: 'start' }),
    );
    expect(marked()).toEqual(['local-first']);
  });

  it.each(['local-id', 'previous:0', 'saved:0'])(
    'opens and briefly marks the first user of a hydrated turn (%s)',
    (id) => {
      const messages: ChatMessage[] = [
        {
          id: 'other:0',
          role: 'assistant',
          historyTurnId: 'other',
          segments: [],
        },
        { id, role: 'user', historyTurnId: 'saved', content: 'Question' },
        {
          id: 'saved:1',
          role: 'assistant',
          historyTurnId: 'saved',
          segments: [],
        },
        {
          id: 'saved:2',
          role: 'user',
          historyTurnId: 'saved',
          content: 'Follow-up',
        },
      ];
      render({ messages, openTurn: 'saved', openPositionRequestNonce: 1 });
      expect(virtual.jump).toHaveBeenLastCalledWith(
        expect.objectContaining({ index: 1, align: 'start' }),
      );
      const marked = () => container.querySelector('[data-chat-opened-turn]');
      expect(marked()?.getAttribute('data-chat-message-id')).toBe(id);
      act(() => vi.advanceTimersByTime(3000));
      expect(marked()).toBeNull();
    },
  );

  it('targets the stable user placeholder and marks it only after refill', () => {
    const page: ChatHistoryPage = {
      limit: 3,
      loaded: false,
      messageIds: ['stable', 'saved:1'],
      requestIds: [['request', 'stable', 'saved']],
    };
    const request = { openTurn: 'saved', openPositionRequestNonce: 1 };
    render({ ...request, messages: [], historyPages: [page] });
    expect(virtual.jump).toHaveBeenLastCalledWith(
      expect.objectContaining({ index: 0, align: 'start' }),
    );
    act(() => vi.advanceTimersByTime(3000));
    render({
      ...request,
      historyPages: [{ ...page, loaded: true }],
      messages: [
        {
          id: 'stable',
          role: 'user',
          historyTurnId: 'saved',
          content: 'Question',
        },
        {
          id: 'saved:1',
          role: 'assistant',
          historyTurnId: 'saved',
          segments: [],
        },
      ],
    });
    expect(
      container
        .querySelector('[data-chat-opened-turn]')
        ?.getAttribute('data-chat-message-id'),
    ).toBe('stable');
  });

  it('prefers turn metadata over a reused ID and still opens legacy user rows', () => {
    render({
      messages: [
        { id: 'old:0', role: 'user', historyTurnId: 'retry', content: 'Retry' },
        { id: 'old:1', role: 'user', content: 'Original' },
      ],
      openTurn: 'old',
      openPositionRequestNonce: 1,
    });
    expect(
      container
        .querySelector('[data-chat-opened-turn]')
        ?.getAttribute('data-chat-message-id'),
    ).toBe('old:1');
  });

  it('stops reading back for a turn once the reader takes the view', () => {
    const load = vi.fn();
    const loaded: ChatMessage[] = [
      {
        id: 'turn-2:0',
        role: 'user',
        content: 'Second',
        historyTurnId: 'turn-2',
      },
    ];
    render({
      messages: loaded,
      openTurn: 'turn-1',
      openPositionRequestNonce: 1,
      hasOlderHistory: true,
      onLoadOlderHistory: load,
    });
    expect(load).toHaveBeenCalled();

    // The reader scrolls up by hand; the page then arrives.
    act(() =>
      container
        .querySelector('[data-chat-thread-root]')
        ?.dispatchEvent(new Event('pointerdown', { bubbles: true })),
    );
    virtual.jump.mockClear();
    load.mockClear();
    render({
      messages: [
        {
          id: 'turn-1:0',
          role: 'user',
          content: 'First',
          historyTurnId: 'turn-1',
        },
        ...loaded,
      ],
      openTurn: 'turn-1',
      openPositionRequestNonce: 1,
      hasOlderHistory: true,
      onLoadOlderHistory: load,
    });
    expect(virtual.jump).not.toHaveBeenCalledWith(
      expect.objectContaining({ align: 'start' }),
    );
    expect(container.querySelector('[data-chat-opened-turn]')).toBeNull();
  });

  it('lets a later request replace one still reading back', () => {
    const load = vi.fn();
    const loaded: ChatMessage[] = [
      {
        id: 'turn-2:0',
        role: 'user',
        content: 'Second',
        historyTurnId: 'turn-2',
      },
    ];
    render({
      messages: loaded,
      openTurn: 'turn-1',
      openPositionRequestNonce: 1,
      hasOlderHistory: true,
      onLoadOlderHistory: load,
    });
    render({
      messages: loaded,
      openTurn: 'turn-2',
      openPositionRequestNonce: 2,
      hasOlderHistory: true,
      onLoadOlderHistory: load,
    });
    virtual.jump.mockClear();
    // The older page arrives: the first request no longer takes the view.
    render({
      messages: [
        {
          id: 'turn-1:0',
          role: 'user',
          content: 'First',
          historyTurnId: 'turn-1',
        },
        ...loaded,
      ],
      openTurn: 'turn-2',
      openPositionRequestNonce: 2,
      hasOlderHistory: false,
      onLoadOlderHistory: load,
    });
    expect(virtual.jump).not.toHaveBeenCalledWith(
      expect.objectContaining({ index: 0, align: 'start' }),
    );
  });

  it('takes a turn that is not loaded for the one running here only when no older history is unread', () => {
    const load = vi.fn();
    const running: ChatMessage[] = [
      {
        id: 'turn-1:0',
        role: 'user',
        content: 'First',
        historyTurnId: 'turn-1',
      },
      { id: 'local-user', role: 'user', content: 'Now' },
      {
        id: 'local-assistant',
        role: 'assistant',
        segments: [{ kind: 'text', text: 'Working' }],
      },
    ];
    const marked = () =>
      [...container.querySelectorAll('[data-chat-opened-turn]')].map((row) =>
        row.getAttribute('data-chat-message-id'),
      );

    // Nothing older is unread, so the turn that is not loaded is this one.
    render({
      messages: running,
      openTurn: 'turn-2',
      openPositionRequestNonce: 1,
      hasOlderHistory: false,
      onLoadOlderHistory: load,
    });
    expect(virtual.jump).toHaveBeenLastCalledWith(
      expect.objectContaining({ index: 1, align: 'start' }),
    );
    expect(marked()).toEqual(['local-user']);
    act(() => vi.advanceTimersByTime(3000));

    // With older history unread it may be an older turn: it is looked for
    // like any other, and the list waits at the end.
    render({
      messages: running,
      openTurn: 'turn-2',
      openPositionRequestNonce: 2,
      hasOlderHistory: true,
      onLoadOlderHistory: load,
    });
    expect(virtual.jump).toHaveBeenLastCalledWith(
      expect.objectContaining({ align: 'end' }),
    );
    expect(marked()).toEqual([]);
    expect(load).toHaveBeenCalled();
    // The history ends without it: it is the running one after all.
    render({
      messages: running,
      openTurn: 'turn-2',
      openPositionRequestNonce: 2,
      hasOlderHistory: false,
      onLoadOlderHistory: load,
    });
    expect(marked()).toEqual(['local-user']);
    act(() => vi.advanceTimersByTime(3000));

    // A send that never reached the server started no turn.
    render({
      messages: [
        running[0]!,
        {
          id: 'unsent',
          role: 'user',
          content: 'Lost',
          delivery: 'undelivered',
        },
      ],
      openTurn: 'turn-2',
      openPositionRequestNonce: 3,
      hasOlderHistory: false,
      onLoadOlderHistory: load,
    });
    expect(marked()).toEqual([]);
  });

  it('stays where it opened when the turn is not in the conversation', () => {
    const load = vi.fn();
    render({
      messages: [
        {
          id: 'turn-1:0',
          role: 'user',
          content: 'First',
          historyTurnId: 'turn-1',
        },
      ],
      openTurn: 'turn-gone',
      openPositionRequestNonce: 1,
      hasOlderHistory: false,
      onLoadOlderHistory: load,
    });
    expect(virtual.jump).toHaveBeenLastCalledWith(
      expect.objectContaining({ align: 'end' }),
    );
    expect(load).not.toHaveBeenCalled();
    expect(container.querySelector('[data-chat-opened-turn]')).toBeNull();
  });

  it.each([false, true])(
    'waits 300 ms from preparation and switches to Thinking only on acceptance, fast=%s',
    (fast) => {
      const user = {
        id: 'optimistic',
        role: 'user' as const,
        content: 'Hello',
      };
      render(
        {
          isLoading: true,
          messages: [{ ...user, sendingSince: Date.now() }],
        },
        299,
      );
      expect(container.querySelector('[data-thinking]')).toBeNull();
      expect(container.textContent).not.toContain('chat.waitingForAI');
      let responseRow;
      if (!fast) {
        act(() => vi.advanceTimersByTime(1));
        expect(
          container.querySelector('[data-chat-message-id="optimistic"]')
            ?.textContent,
        ).not.toContain('chat.waitingForAI');
        const waiting = container.querySelector('[role="status"]');
        expect(waiting?.textContent).toBe('chat.waitingForAI');
        responseRow = waiting?.parentElement;
        expect(container.querySelector('[data-thinking]')).toBeNull();
      }
      render({ isLoading: true, messages: [user] });
      const thinking = container.querySelector('[data-thinking]');
      expect(thinking).not.toBeNull();
      if (!fast) expect(thinking?.parentElement).toBe(responseRow);
      expect(container.textContent).not.toContain('chat.waitingForAI');
      expect(container.querySelectorAll('[data-user]')).toHaveLength(1);
      render({ isLoading: true, messages: [user, messages[1]] });
      expect(container.querySelector('[data-thinking]')).toBeNull();
      expect(container.textContent).not.toContain('chat.waitingForAI');
      expect(
        container
          .querySelector('[data-assistant]')
          ?.getAttribute('data-streaming'),
      ).toBe('true');
    },
  );

  it('does not flash Waiting or Thinking when output arrives before the delay', () => {
    const user = {
      id: 'early',
      role: 'user' as const,
      content: 'Hello',
      sendingSince: Date.now(),
    };
    render({ isLoading: true, messages: [user] }, 299);
    render({ isLoading: true, messages: [user, messages[1]] }, 1);
    expect(container.querySelector('[data-assistant]')).not.toBeNull();
    expect(container.querySelector('[data-thinking]')).toBeNull();
    expect(container.textContent).not.toContain('chat.waitingForAI');
  });

  it('counts elapsed preparation time before mounting and clears the wait on failure', () => {
    const user = { id: 'preparing', role: 'user' as const, content: 'Hello' };
    render(
      {
        messages: [
          { ...user, delivery: 'confirming', sendingSince: Date.now() - 300 },
        ],
      },
      0,
    );
    expect(container.textContent).toContain('chat.waitingForAI');
    expect(container.querySelector('[data-thinking]')).toBeNull();
    render({ messages: [{ ...user, delivery: 'undelivered' }] });
    expect(container.textContent).not.toContain('chat.waitingForAI');
    expect(container.textContent).toContain('chat.sendNotDelivered');
  });

  it('reads as stopped while a Stop is unconfirmed', () => {
    render({ isLoading: true, stopping: true });
    expect(
      container
        .querySelector('[data-assistant]')
        ?.getAttribute('data-streaming'),
    ).not.toBe('true');
    expect(
      container.querySelector('[data-assistant]')?.getAttribute('data-mermaid'),
    ).toBe('false');
    render({ isLoading: false });
    expect(
      container.querySelector('[data-assistant]')?.getAttribute('data-mermaid'),
    ).toBe('true');
    render({
      messages: [{ id: 'send', role: 'user', content: 'Next' }],
      isLoading: true,
      stopping: true,
    });
    expect(container.querySelector('[data-thinking]')).toBeNull();
    render({
      messages: [{ id: 'send', role: 'user', content: 'Next' }],
      isLoading: true,
    });
    expect(container.querySelector('[data-thinking]')).not.toBeNull();
  });

  it('preserves rendering contracts and only marks the actual live assistant', () => {
    render({ isLoading: true });
    expect(
      container.querySelector('[data-user]')?.getAttribute('data-input-kind'),
    ).toBe('ink-intent');
    expect(
      container
        .querySelector('[data-assistant]')
        ?.getAttribute('data-streaming'),
    ).toBe('true');
    expect(
      container
        .querySelector('[data-assistant]')
        ?.getAttribute('data-comments'),
    ).toBe('true');
    render({
      messages: [...messages, { id: 'next', role: 'user', content: 'Next' }],
      isLoading: true,
    });
    expect(
      container
        .querySelector('[data-assistant]')
        ?.getAttribute('data-streaming'),
    ).toBe('false');
    const thinking = container.querySelector('[data-thinking]');
    expect(thinking).not.toBeNull();
    expect(thinking?.parentElement?.className).toContain('ml-1 px-4 py-2');
    expect(thinking?.parentElement?.parentElement?.className).toContain('pl-3');
    expect(thinking?.parentElement?.parentElement?.className).toContain(
      '--chat-scrollbar-width',
    );
    render({ isLoading: true });
    expect(container.querySelector('[data-thinking]')).toBeNull();
  });

  it('preserves end status and disables comments in inactive panels', () => {
    render({
      messages: [
        ...messages,
        { id: 'status', role: 'status', status: 'interrupted' },
      ],
      isActive: false,
    });
    expect(
      container
        .querySelector('[data-assistant]')
        ?.getAttribute('data-end-status'),
    ).toBe('interrupted');
    expect(
      container
        .querySelector('[data-assistant]')
        ?.getAttribute('data-comments'),
    ).toBe('false');
    expect(virtual.jump).not.toHaveBeenCalled();
  });

  it('uses metadata to keep evicted messages addressable and fetches visible pages', () => {
    const page = {
      before: 'cursor',
      limit: 3,
      messageIds: ['older'],
      loaded: false,
    };
    const load = vi.fn();
    render({ historyPages: [page], onLoadHistoryPage: load });
    expect(virtual.props.data).toEqual(['older', 'user', 'assistant']);
    act(() => {
      const onRange = virtual.props.rangeChanged as (range: {
        startIndex: number;
        endIndex: number;
      }) => void;
      onRange({ startIndex: 1_000_000, endIndex: 1_000_001 });
    });
    expect(load).toHaveBeenCalledWith(page);
    expect(container.querySelector('[aria-busy=true]')).not.toBeNull();
  });

  it('automatically requests older history without a show-earlier button', () => {
    const load = vi.fn();
    render({ hasOlderHistory: true, onLoadOlderHistory: load });
    act(() =>
      container
        .querySelector('[data-chat-thread-root]')
        ?.dispatchEvent(new Event('pointerdown', { bubbles: true })),
    );
    act(() => (virtual.props.startReached as () => void)());
    expect(load).toHaveBeenCalledOnce();
    expect(container.textContent).not.toContain('chat.showEarlierTurns');
  });

  it('resends the message a failed row belongs to, not the latest one', () => {
    const retry = vi.fn();
    const failed = {
      id: 'failed',
      role: 'user' as const,
      content: 'Failed earlier',
    };
    render({
      messages: [
        failed,
        { id: 'failed-status', role: 'status', status: 'error' },
        { id: 'later', role: 'user', content: 'Sent afterwards' },
        {
          id: 'later-answer',
          role: 'assistant',
          segments: [{ kind: 'text', text: 'Answer' }],
        },
      ],
      onRetry: retry,
    });
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-chat-message-id="failed-status"] button',
        )
        ?.click(),
    );
    expect(retry).toHaveBeenCalledExactlyOnceWith(failed);
  });

  it('disables failed Inbox removal only while Stop is pending', () => {
    const remove = vi.fn();
    const failed = {
      id: 'failed',
      role: 'user' as const,
      content: 'Failed earlier',
      requestId: 'r',
      delivery: 'undelivered' as const,
      failedInboxCanvasId: 'space',
    };
    const show = (stopping: boolean) => {
      render({ messages: [failed], stopping, onRemoveFailed: remove });
      return container.querySelector<HTMLButtonElement>(
        '[aria-label="chat.removeFromQueue"]',
      );
    };
    expect(show(false)?.disabled).toBe(false);
    const pending = show(true);
    expect(pending?.disabled).toBe(true);
    act(() => pending?.click());
    expect(remove).not.toHaveBeenCalled();
    const restored = show(false);
    act(() => restored?.click());
    expect(remove).toHaveBeenCalledExactlyOnceWith('space', 'r');
  });

  it('offers a resend under an undelivered message and nothing under one being confirmed', () => {
    const retry = vi.fn();
    const undelivered = {
      id: 'not-sent',
      role: 'user' as const,
      content: 'Never delivered',
      delivery: 'undelivered' as const,
    };
    render({
      messages: [
        undelivered,
        {
          id: 'waiting',
          role: 'user',
          content: 'Did this arrive?',
          delivery: 'confirming',
        },
      ],
      onRetry: retry,
    });
    expect(
      container.querySelector('[data-chat-message-id="waiting"]')?.textContent,
    ).not.toContain('chat.sendNotDelivered');
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-chat-message-id="not-sent"] [aria-label="messages.retry"]',
        )
        ?.click(),
    );
    expect(retry).toHaveBeenCalledExactlyOnceWith(undelivered);
  });

  it('stops automatic retries on page errors and offers an explicit retry', () => {
    const load = vi.fn();
    const retry = vi.fn();
    render({
      hasOlderHistory: true,
      olderHistoryError: 'Offline',
      onLoadOlderHistory: load,
      onRetryHistory: retry,
    });
    act(() => (virtual.props.startReached as () => void)());
    expect(load).not.toHaveBeenCalled();
    expect(container.querySelector('[role=alert]')?.textContent).toContain(
      'Offline',
    );
    act(() => container.querySelector('button')?.click());
    expect(retry).toHaveBeenCalledOnce();
    expect(load).not.toHaveBeenCalled();
  });

  it('loads older turns on upward keyboard intent even when the list cannot scroll', () => {
    const load = vi.fn();
    render({ hasOlderHistory: true, onLoadOlderHistory: load });
    expect(load).not.toHaveBeenCalled();
    act(() =>
      container
        .querySelector('[data-chat-thread-root]')
        ?.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }),
        ),
    );
    expect(load).toHaveBeenCalledOnce();
  });

  it('loads older turns on an upward touch-scroll attempt without a scroll event', () => {
    const load = vi.fn();
    render({ hasOlderHistory: true, onLoadOlderHistory: load });
    const scroller = container.querySelector('[data-chat-thread-root]');
    for (const [type, clientY] of [
      ['touchstart', 100],
      ['touchmove', 150],
    ] as const) {
      const event = new Event(type, { bubbles: true });
      Object.defineProperty(event, 'touches', { value: [{ clientY }] });
      act(() => scroller?.dispatchEvent(event));
    }
    expect(load).toHaveBeenCalledOnce();
  });
  it('keeps the empty disclaimer separate from hydration and generation', () => {
    render({ messages: [] });
    expect(
      container.querySelector('[data-chat-empty-disclaimer]'),
    ).not.toBeNull();
    render({ messages: [], isHistoryLoading: true });
    expect(container.querySelector('[data-chat-empty-disclaimer]')).toBeNull();
    expect(container.querySelector('[data-loading]')).not.toBeNull();
  });

  it('restores the latest end before paint when a background turn expands both page boundaries', async () => {
    const { forgetPreviewScrollPosition, readChatViewport } =
      await import('@/store/previewWorkspace/scrollMemory');
    const viewKey = 'chat:canvas-1:background';
    render({ viewKey }, 0);
    const scroller = container.querySelector<HTMLElement>(
      '[data-chat-thread-root]',
    );
    const row = scroller?.querySelector<HTMLElement>(
      '[data-chat-message-id="assistant"]',
    );
    if (!scroller || !row) throw new Error('Missing message viewport');
    row.getBoundingClientRect = () => new DOMRect(0, 0, 300, 300);
    let height = 1000;
    Object.defineProperty(scroller, 'scrollHeight', { get: () => height });
    act(() => vi.advanceTimersByTime(600));
    expect(readChatViewport(viewKey)?.atBottom).toBe(true);
    const first = virtual.props.firstItemIndex;
    render({ viewKey, isActive: false });
    height = 1700;
    scroller.scrollTop = 500;
    render(
      {
        viewKey,
        activationId: 2,
        messages: [
          { id: 'earlier', role: 'user', content: 'Earlier' },
          ...messages,
          { id: 'next', role: 'user', content: 'Next' },
          {
            id: 'reply',
            role: 'assistant',
            segments: [{ kind: 'text', text: 'New' }],
          },
        ],
      },
      0,
    );
    expect(virtual.props.firstItemIndex).toBe(first);
    expect(virtual.jump).toHaveBeenLastCalledWith(
      expect.objectContaining({ index: 4, align: 'end' }),
    );
    expect(scroller.scrollTop).toBe(height);
    forgetPreviewScrollPosition(viewKey);
  });

  it('reconciles a remapped scroll anchor while hidden and never shows readingPositionUnavailable', async () => {
    const {
      forgetPreviewScrollPosition,
      remapMessageListScrollAnchor,
      rememberMessageListScrollAnchor,
    } = await import('@/store/previewWorkspace/scrollMemory');
    const viewKey = 'chat:canvas-1:thread-remap';
    const fakeScroller = document.createElement('div');
    Object.defineProperty(fakeScroller, 'clientHeight', { value: 500 });
    fakeScroller.getBoundingClientRect = () => new DOMRect(0, 0, 300, 500);
    const fakeRow = document.createElement('div');
    fakeRow.dataset.chatMessageId = 'temp-id';
    fakeRow.getBoundingClientRect = () => new DOMRect(0, 24, 300, 100);
    fakeScroller.append(fakeRow);
    rememberMessageListScrollAnchor(fakeScroller, viewKey);

    render({
      viewKey,
      isActive: true,
      messages: [{ id: 'temp-id', role: 'user', content: 'Hello' }],
    });
    virtual.jump.mockClear();

    // Hide the tab, then simulate background history completion remapping temp-id -> turn-1:0
    render({
      viewKey,
      isActive: false,
      messages: [{ id: 'temp-id', role: 'user', content: 'Hello' }],
    });
    remapMessageListScrollAnchor(viewKey, new Map([['temp-id', 'turn-1:0']]));
    render({
      viewKey,
      isActive: false,
      messages: [
        {
          id: 'turn-1:0',
          historyTurnId: 'turn-1',
          role: 'user',
          content: 'Hello',
        },
        {
          id: 'turn-1:1',
          historyTurnId: 'turn-1',
          role: 'assistant',
          segments: [{ kind: 'text', text: 'Reply' }],
        },
      ],
    });

    const scroller = container.querySelector<HTMLElement>(
      '[data-chat-thread-root]',
    );
    const row = scroller?.querySelector<HTMLElement>(
      '[data-chat-message-id="turn-1:0"]',
    );
    if (!scroller || !row) throw new Error('Missing message viewport');
    row.getBoundingClientRect = () =>
      new DOMRect(0, 160 - scroller.scrollTop, 300, 100);
    // Restore the remapped row at its original offset without an asynchronous index jump.
    render({
      viewKey,
      isActive: true,
      activationId: 2,
      messages: [
        {
          id: 'turn-1:0',
          historyTurnId: 'turn-1',
          role: 'user',
          content: 'Hello',
        },
        {
          id: 'turn-1:1',
          historyTurnId: 'turn-1',
          role: 'assistant',
          segments: [{ kind: 'text', text: 'Reply' }],
        },
      ],
    });
    expect(row.getBoundingClientRect().top).toBe(24);
    expect(virtual.jump).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain(
      'chat.readingPositionUnavailable',
    );
    forgetPreviewScrollPosition(viewKey);
  });
});
