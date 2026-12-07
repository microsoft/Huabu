// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { useAcpProfilesStore } from '@/store/acpProfilesStore';
import useCanvasStore from '@/store/canvasStore';
import { selectThreadQuotedComments, useChatStore } from '@/store/chatStore';
import { usePanelStore } from '@/store/panelStore';
import { createEmptyWorkspace } from '@/store/previewWorkspace/model';
import { usePreviewWorkspaceStore } from '@/store/previewWorkspace/store';
import { copyToClipboard } from '@/utils/io/clipboard';

import { MilkdownMessageCard } from './MilkdownMessageCard';
import { AIMessage } from './index';
import { ChatSessionProvider } from '@/hooks/useChatSession';

import type { MilkdownPreviewSelection } from '@/components/Milkdown/MilkdownPreview';

const ctx2dMock = {
  fillRect: () => {},
  clearRect: () => {},
  getImageData: () => ({ data: new Uint8ClampedArray(4) }),
  putImageData: () => {},
  createImageData: () => ({ data: new Uint8ClampedArray(4) }),
  setTransform: () => {},
  drawImage: () => {},
  save: () => {},
  fillText: () => {},
  restore: () => {},
  beginPath: () => {},
  moveTo: () => {},
  lineTo: () => {},
  closePath: () => {},
  stroke: () => {},
  translate: () => {},
  scale: () => {},
  rotate: () => {},
  arc: () => {},
  fill: () => {},
  measureText: () => ({ width: 0 }),
  transform: () => {},
  rect: () => {},
  clip: () => {},
};

if (typeof HTMLCanvasElement !== 'undefined') {
  HTMLCanvasElement.prototype.getContext = (() => ctx2dMock) as unknown as typeof HTMLCanvasElement.prototype.getContext;
}


const sendQuotedCommentDirectMock = vi.hoisted(() => vi.fn());

vi.mock('@/components/Messages/quotedCommentNotification', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/Messages/quotedCommentNotification')>();
  return {
    ...actual,
    sendQuotedCommentDirect: sendQuotedCommentDirectMock,
  };
});

const preview = vi.hoisted(() => ({
  select: undefined as
    | ((selection: MilkdownPreviewSelection | null) => void)
    | undefined,
}));
vi.mock('@/components/Milkdown', () => ({
  MilkdownPreview: ({
    onTextSelection,
  }: {
    onTextSelection?: typeof preview.select;
  }) => {
    preview.select = onTextSelection;
    return <div>Answer</div>;
  },
}));
vi.mock('@/utils/io/clipboard', () => ({
  copyToClipboard: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/hooks/useAcpProfiles', () => ({
  useAcpProfiles: () => ({
    profiles: [],
    loaded: true,
    error: null,
    refresh: vi.fn(),
  }),
}));

const selection: MilkdownPreviewSelection = {
  range: { from: 1, to: 8 },
  text: 'selected passage',
  markdown: '**selected** passage',
  contextBefore: 'Before ',
  contextAfter: ' after',
  position: { x: 20, y: 20 },
};
let root: Root;
let host: HTMLDivElement;
beforeEach(async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
      setItem: (key: string, value: string) => {
        store.set(key, String(value));
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
      clear: () => {
        store.clear();
      },
    });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  await i18n.changeLanguage('en');
  useCanvasStore.setState({
    canvasId: 'space',
    nodes: [],
    pendingForkThreadIds: {},
  });
  useChatStore.setState({ threadsById: {} });
  useAcpProfilesStore.setState({ loaded: true, profiles: [] });
  usePanelStore.setState({ focusChatInputRequest: null });
  usePreviewWorkspaceStore.setState({
    canvasId: 'space',
    workspace: createEmptyWorkspace('group'),
  });
  vi.mocked(copyToClipboard).mockReset().mockResolvedValue(undefined);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function render(enabled = true, remote = false, extraProps: Record<string, unknown> = {}) {
  await act(async () =>
    root.render(
      <MilkdownMessageCard
        content="Answer"
        threadId="thread"
        messageId="message"
        enableComments={enabled}
        sourceCanvasId={remote ? 'remote' : undefined}
          {...(extraProps as Record<string, never>)}
        canvasActionsDisabled={remote}
      />,
    ),
  );
  await act(async () => preview.select?.(selection));
}
function button(name: string) {
  const result = document.querySelector<HTMLButtonElement>(
    `button[aria-label="${name}"]`,
  );
  if (!result) throw new Error(`Missing ${name}`);
  return result;
}
function confirmComment() {
  const input = document.querySelector<HTMLTextAreaElement>(
    'textarea[aria-label="Comment"]',
  );
  if (!input) throw new Error('Missing comment editor');
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value',
    )?.set?.call(input, 'Explain this');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  act(() => button('Add to input').click());
}

it('stages one captured quote directly into the current draft without sending', async () => {
  useChatStore.getState().setDraft('thread', 'Keep my draft');
  await render();
  expect(document.querySelectorAll('.canvas-context-toolbar')).toHaveLength(2);
  expect(document.querySelector('.ink-agent-destination-trigger')).toBeNull();
  expect(document.querySelector('textarea')).toBeNull();
  act(() => button('Comment on selection').click());
  expect(button('Add to input').disabled).toBe(true);
  expect(
    selectThreadQuotedComments(useChatStore.getState(), 'thread'),
  ).toHaveLength(0);
  confirmComment();
  expect(
    selectThreadQuotedComments(useChatStore.getState(), 'thread'),
  ).toMatchObject([
    {
      quote: 'selected passage',
      comment: 'Explain this',
      contextBefore: 'Before ',
      contextAfter: ' after',
      source: {
        kind: 'chat',
        canvasId: 'space',
        threadId: 'thread',
        messageId: 'message',
      },
    },
  ]);
  expect(useChatStore.getState().threadsById.thread.draft).toBe(
    'Keep my draft',
  );
  expect(useChatStore.getState().threadsById.thread.messages).toEqual([]);
  expect(usePanelStore.getState().focusChatInputRequest?.threadId).toBe(
    'thread',
  );
});

it('copies plain selection and exposes clipboard failure for retry', async () => {
  vi.mocked(copyToClipboard).mockRejectedValueOnce(new Error('denied'));
  await render();
  await act(async () => button('Copy').click());
  expect(document.querySelector('[role="alert"]')?.textContent).toContain(
    'Could not copy',
  );
  await act(async () => button('Copy').click());
  expect(copyToClipboard).toHaveBeenLastCalledWith('selected passage');
  expect(
    document.querySelector('[aria-label="Comment on selection"]'),
  ).toBeNull();
});

it('saves Markdown with the original Chat thread attribution', async () => {
  const add = vi
    .spyOn(useCanvasStore.getState(), 'addNode')
    .mockReturnValue(undefined);
  await render();
  act(() => button('Add as note').click());
  expect(add).toHaveBeenCalledWith({
    nodeType: 'note',
    data: {
      content: '**selected** passage',
      origin: { type: 'user-from-chat', threadId: 'thread' },
    },
  });
});

it('keeps remote Chat quotes attributed and Canvas-only actions disabled', async () => {
  await render(true, true);
  expect(button('Add as note').disabled).toBe(true);
  act(() => button('Comment on selection').click());
  confirmComment();
  expect(
    selectThreadQuotedComments(useChatStore.getState(), 'thread')[0]?.source,
  ).toMatchObject({
    kind: 'chat',
    canvasId: 'remote',
    threadId: 'thread',
  });
});

it('does not offer selection actions when comments are disabled', async () => {
  await render(false);
  expect(preview.select).toBeUndefined();
  expect(document.querySelector('.canvas-context-toolbar')).toBeNull();
});

it('keeps quotes in their source Chat even when other conversations exist', async () => {
  useCanvasStore.setState({
    nodes: [
      {
        id: 'other-agent',
        type: 'question',
        position: { x: 0, y: 0 },
        data: { label: 'Other conversation', threadId: 'other-thread' },
      },
    ],
  });
  await render();
  expect(document.querySelector('[aria-haspopup="menu"]')).toBeNull();
  act(() => button('Comment on selection').click());
  expect(document.querySelector('.ink-agent-destination-trigger')).toBeNull();
  confirmComment();
  expect(
    selectThreadQuotedComments(useChatStore.getState(), 'thread'),
  ).toHaveLength(1);
  expect(
    selectThreadQuotedComments(useChatStore.getState(), 'other-thread'),
  ).toHaveLength(0);
  expect(usePreviewWorkspaceStore.getState().workspace.groups).toHaveLength(1);
});

it('does not stage a quote into a pending fork', async () => {
  await render();
  useCanvasStore.setState({ pendingForkThreadIds: { thread: true } });
  act(() => button('Comment on selection').click());
  confirmComment();
  expect(
    selectThreadQuotedComments(useChatStore.getState(), 'thread'),
  ).toHaveLength(0);
  expect(usePanelStore.getState().focusChatInputRequest).toBeNull();
});

it('cancels an unwritten comment without changing the draft', async () => {
  useChatStore.getState().setDraft('thread', 'Keep this');
  await render();
  act(() => button('Comment on selection').click());
  act(() =>
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    ),
  );
  expect(
    selectThreadQuotedComments(useChatStore.getState(), 'thread'),
  ).toHaveLength(0);
  expect(useChatStore.getState().threadsById.thread.draft).toBe('Keep this');
  act(() => preview.select?.({ ...selection, text: 'another passage' }));
  act(() => button('Comment on selection').click());
  confirmComment();
  expect(
    selectThreadQuotedComments(useChatStore.getState(), 'thread')[0]?.quote,
  ).toBe('another passage');

  });
  it('preserves explicit chatSession and mode precedence over fallbacks on submit', async () => {
    sendQuotedCommentDirectMock.mockReset();
    useChatStore.setState({
      threadsById: {
        thread: {
          threadId: 'thread',
          lastAction: 'ask',
          quotedComments: [],
          pendingQuotedComments: [],
        },
      },
    } as never);

    await render(true, false, {
      chatSession: {
        id: 'explicit-session',
        owner: 'explicit-owner',
        threadId: 'thread',
        canvasId: 'space',
        ownerCanvasId: 'space',
        conversationView: null,
      },
      mode: 'operate',
    });

    act(() => {
      button('Comment on selection').click();
    });

    const input = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Comment"]');
    if (!input) throw new Error('Missing comment editor');

    act(() => {
      input.focus();
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
      setter?.call(input, 'Explicit precedence check');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        })
      );
    });

    expect(sendQuotedCommentDirectMock).toHaveBeenCalled();
    const callArg = sendQuotedCommentDirectMock.mock.calls[0]?.[0] as { session?: { id?: string; owner?: string; threadId?: string }; mode?: string } | undefined;
    expect(callArg?.session).toMatchObject({ id: 'explicit-session', owner: 'explicit-owner', threadId: 'thread' });
    expect(callArg?.mode).toBe('operate');
  });

  it('falls back cleanly when chatSession and mode props are omitted', async () => {
    sendQuotedCommentDirectMock.mockReset();
    useChatStore.setState({
      threadsById: {
        thread: {
          threadId: 'thread',
          lastAction: 'ask',
          quotedComments: [],
          pendingQuotedComments: [],
        },
      },
    } as never);

    await render();

    act(() => {
      button('Comment on selection').click();
    });

    const input = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Comment"]');
    if (!input) throw new Error('Missing comment editor');

    act(() => {
      input.focus();
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
      setter?.call(input, 'Fallback resolution check');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        })
      );
    });

    expect(sendQuotedCommentDirectMock).toHaveBeenCalled();
    const fallbackArg = sendQuotedCommentDirectMock.mock.calls[0]?.[0] as { session?: { id?: string; threadId?: string; canvasId?: string; ownerCanvasId?: string }; mode?: string } | undefined;
    expect(fallbackArg?.mode).toBe('ask');
    expect(fallbackArg?.session).toMatchObject({ threadId: 'thread', canvasId: 'space', ownerCanvasId: 'space' });
  });

  it('prefers explicit chatSession and mode props over ChatSessionProvider context', async () => {
    sendQuotedCommentDirectMock.mockReset();

    useChatStore.setState({
      threadsById: {
        thread: {
          threadId: 'thread',
          lastAction: 'ask',
          quotedComments: [],
          pendingQuotedComments: [],
        },
      },
    } as never);

    const providerSession = {
      id: 'provider-session',
      owner: 'provider-owner',
      threadId: 'thread',
      canvasId: 'space',
      ownerCanvasId: 'space',
      conversationView: null,
    };

    const explicitSession = {
      id: 'explicit-prop-session',
      owner: 'explicit-prop-owner',
      threadId: 'thread',
      canvasId: 'space',
      ownerCanvasId: 'space',
      conversationView: null,
    };

    await act(async () => {
      root.render(
        <ChatSessionProvider value={providerSession as never}>
          <MilkdownMessageCard
            content="Answer"
            threadId="thread"
            messageId="message"
            enableComments={true}
            chatSession={explicitSession as never}
            mode={'operate' as never}
          />
        </ChatSessionProvider>
      );
    });

    act(() => {
      preview.select?.(selection);
    });

    act(() => {
      button('Comment on selection').click();
    });

    const input = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Comment"]');
    if (!input) throw new Error('Missing comment editor');

    act(() => {
      input.focus();
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
      setter?.call(input, 'Provider precedence check');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    act(() => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        })
      );
    });

    expect(sendQuotedCommentDirectMock).toHaveBeenCalled();
    const callArg = sendQuotedCommentDirectMock.mock.calls[0]?.[0] as { session?: { id?: string; owner?: string }; mode?: string } | undefined;
    expect(callArg?.session).toMatchObject({ id: 'explicit-prop-session', owner: 'explicit-prop-owner' });
    expect(callArg?.mode).toBe('operate');
  });

  it('falls back to ChatSessionProvider session when chatSession prop is omitted', async () => {
    sendQuotedCommentDirectMock.mockReset();

    useChatStore.setState({
      threadsById: {
        thread: {
          threadId: 'thread',
          lastAction: 'plan',
          quotedComments: [],
          pendingQuotedComments: [],
        },
      },
    } as never);

    const providerSession = {
      id: 'provider-fallback-session',
      owner: 'provider-fallback-owner',
      threadId: 'thread',
      canvasId: 'space',
      ownerCanvasId: 'space',
      conversationView: null,
    };

    await act(async () => {
      root.render(
        <ChatSessionProvider value={providerSession as never}>
          <MilkdownMessageCard
            content="Answer"
            threadId="thread"
            messageId="message"
            enableComments={true}
          />
        </ChatSessionProvider>
      );
    });

    act(() => {
      preview.select?.(selection);
    });

    act(() => {
      button('Comment on selection').click();
    });

    const input = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Comment"]');
    if (!input) throw new Error('Missing comment editor');

    act(() => {
      input.focus();
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
      setter?.call(input, 'Provider fallback check');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    act(() => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        })
      );
    });

    expect(sendQuotedCommentDirectMock).toHaveBeenCalled();
    const callArg = sendQuotedCommentDirectMock.mock.calls[0]?.[0] as { session?: { id?: string; owner?: string }; mode?: string } | undefined;
    expect(callArg?.session).toMatchObject({ id: 'provider-fallback-session', owner: 'provider-fallback-owner' });
    expect(callArg?.mode).toBe('plan');
  });

  it('forwards chatSession and mode through AIMessage to MilkdownMessageCard', async () => {
    sendQuotedCommentDirectMock.mockReset();

    useChatStore.setState({
      threadsById: {
        thread: {
          threadId: 'thread',
          lastAction: 'ask',
          quotedComments: [],
          pendingQuotedComments: [],
        },
      },
    } as never);

    const providerSession = {
      id: 'provider-context-session',
      owner: 'provider-context-owner',
      threadId: 'thread',
      canvasId: 'space',
      ownerCanvasId: 'space',
      conversationView: null,
    };

    const forwardedSession = {
      id: 'aimessage-forwarded-session',
      owner: 'aimessage-forwarded-owner',
      threadId: 'thread',
      canvasId: 'space',
      ownerCanvasId: 'space',
      conversationView: null,
    };

    await act(async () => {
      root.render(
        <ChatSessionProvider value={providerSession as never}>
          <AIMessage
          messageId="message"
          segments={[{ type: 'assistant', content: 'Answer' }] as never}
          enableComments={true}
          chatSession={forwardedSession as never}
          mode={'operate' as never}
        />
        </ChatSessionProvider>
      );
    });

    await act(async () => {
      preview.select?.(selection);
    });

    act(() => {
      button('Comment on selection').click();
    });

    const input = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Comment"]');
    if (!input) throw new Error('Missing comment editor');

    act(() => {
      input.focus();
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
      setter?.call(input, 'AIMessage forwarding check');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    act(() => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        })
      );
    });

    expect(sendQuotedCommentDirectMock).toHaveBeenCalled();
    const callArg = sendQuotedCommentDirectMock.mock.calls[0]?.[0] as { session?: { id?: string; owner?: string }; mode?: string } | undefined;
    expect(callArg?.session).toMatchObject({ id: 'aimessage-forwarded-session', owner: 'aimessage-forwarded-owner' });
    expect(callArg?.mode).toBe('operate');
  });
