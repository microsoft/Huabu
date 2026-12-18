// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  canWrite: true,
  send: vi.fn(),
  target: {} as Record<string, unknown>,
  addQuotedComment: vi.fn(),
  popover: null as null | {
    onAdd: (comment: string) => void;
    onSend?: (comment: string) => void;
    addDisabled?: boolean;
    sendOnly?: boolean;
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/components/Panels/Canvas/spaceAssistantDispatch', () => ({
  sendToSpaceAssistant: mocks.send,
  // As the real one: the same id for the same submission.
  retainedRequestId: (
    held: { key: string; id: string } | null | undefined,
    key: string,
  ) => (held?.key === key ? held : { key, id: `request-${Math.random()}` }),
}));
vi.mock('@/components/Common/Toast', () => ({ toast: vi.fn() }));
vi.mock('@/store/spaceDocumentStore', () => ({
  useSpaceCanWrite: () => mocks.canWrite,
}));
vi.mock('@/store/acpProfilesStore', () => ({
  getDefaultAgentBinding: () => ({ kind: 'internal' }),
}));
vi.mock('@/hooks/useCommentDestination', () => ({
  commentDestinationTitle: (item: { title: string }) => item.title,
  useCommentDestination: () => mocks.target,
}));
vi.mock('@/components/Common/DropdownMenu', () => ({
  DropdownMenu: ({
    trigger,
    children,
  }: {
    trigger: React.ReactNode;
    children: React.ReactNode;
  }) => (
    <div>
      {trigger}
      <div role="menu">{children}</div>
    </div>
  ),
  DropdownMenuItem: ({
    children,
    onClick,
    disabled,
    ...rest
  }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button role="menuitem" onClick={onClick} disabled={disabled} {...rest}>
      {children}
    </button>
  ),
}));
vi.mock('./AIMessage/FragmentCommentPopover', () => ({
  FragmentCommentPopover: (props: {
    onAdd: (comment: string) => void;
    onSend?: (comment: string) => void;
    addDisabled?: boolean;
    sendOnly?: boolean;
    children: React.ReactNode;
  }) => {
    mocks.popover = props;
    return <div>{props.children}</div>;
  },
}));
vi.mock('./quotedCommentNotification', () => ({
  revealQuotedCommentDraft: vi.fn(),
  sendQuotedCommentDirect: vi.fn(),
}));

import { useChatStore } from '@/store/chatStore';
import { useSpaceAssistantStore } from '@/store/spaceAssistantStore';

import { PreviewCommentEditor } from './PreviewCommentEditor';

import type { PreviewCommentCapture } from './PreviewCommentEditor';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const capture = {
  selection: {
    text: 'the pricing table',
    contextBefore: 'before',
    contextAfter: 'after',
    position: { x: 0, y: 0 },
    selectionRect: undefined,
  },
  source: {
    kind: 'note',
    canvasId: 'space-1',
    nodeId: 'note-1',
    snapshotRevision: 'r1',
  },
} as unknown as PreviewCommentCapture;

let root: Root;
let container: HTMLDivElement;
const onDismiss = vi.fn();

async function render(source = capture) {
  await act(async () =>
    root.render(
      <PreviewCommentEditor capture={source} onDismiss={onDismiss} />,
    ),
  );
}

const items = () => [
  ...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.send.mockResolvedValue(true);
  useSpaceAssistantStore.setState({ enabled: true, loaded: true });
  mocks.target = {
    candidates: [
      { nodeId: 'q1', threadId: 't1', title: 'Chart', available: true },
    ],
    otherSpaceCandidates: [],
    hasOtherSpaces: false,
    otherSpacesExpanded: false,
    otherSpacesLoading: false,
    destination: null,
    available: false,
    loading: false,
    scopeValid: true,
    temporary: false,
    error: null,
    resolve: () => null,
    choose: vi.fn(),
    rememberStaged: vi.fn(),
    toggleOtherSpaces: vi.fn(),
    retry: vi.fn(),
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  vi.spyOn(useChatStore.getState(), 'addQuotedComment');
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useSpaceAssistantStore.setState({ enabled: false, loaded: true });
  mocks.canWrite = true;
});

describe('PreviewCommentEditor with the Space Assistant', () => {
  it('offers it first when it is on, and not otherwise', async () => {
    await render();
    expect(items()[0]?.textContent).toBe('spaceAssistant.name');
    useSpaceAssistantStore.setState({ enabled: false });
    await render();
    expect(items().some((i) => i.textContent === 'spaceAssistant.name')).toBe(
      false,
    );
  });

  it('offers it only for a Space the person can write to', async () => {
    mocks.canWrite = false;
    await render();
    expect(items().some((i) => i.textContent === 'spaceAssistant.name')).toBe(
      false,
    );
  });

  it('marks one current destination: the last conversation used is not also checked while the assistant is chosen', async () => {
    mocks.target.destination = { nodeId: 'q1', threadId: 't1' };
    await render();
    const checked = () =>
      items().filter((item) => item.getAttribute('aria-current') === 'true');
    // Before it is chosen the remembered conversation is the current one.
    expect(checked().map((i) => i.textContent)).toEqual(['Chart']);
    await act(async () => items()[0]?.click());
    expect(checked().map((i) => i.textContent)).toEqual([
      'spaceAssistant.name',
    ]);
  });

  it('offers no way to keep the comment for later while it is chosen', async () => {
    await render();
    expect(mocks.popover?.sendOnly).toBe(false);
    await act(async () => items()[0]?.click());
    expect(mocks.popover?.sendOnly).toBe(true);
  });

  it('keeps the form when the Server did not take the comment', async () => {
    mocks.send.mockResolvedValue(false);
    await render();
    await act(async () => items()[0]?.click());
    act(() => mocks.popover?.onAdd('add a deposit column'));
    await act(async () => undefined);
    expect(onDismiss).not.toHaveBeenCalled();
    act(() => mocks.popover?.onAdd('add a deposit column'));
    expect(mocks.send).toHaveBeenCalledTimes(2);
  });

  it('sends an unchanged comment again under the same request id', async () => {
    mocks.send.mockResolvedValue(false);
    await render();
    await act(async () => items()[0]?.click());
    act(() => mocks.popover?.onAdd('add a column'));
    await act(async () => undefined);
    act(() => mocks.popover?.onAdd('add a column'));
    await act(async () => undefined);
    act(() => mocks.popover?.onAdd('add two columns'));
    const ids = mocks.send.mock.calls.map((call) => call[0].requestId);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it('sends the comment to it, naming the passage and the node it came from', async () => {
    await render();
    await act(async () => items()[0]?.click());
    // Nothing else is needed: no conversation has to be available.
    expect(mocks.popover?.addDisabled).toBe(false);
    act(() => mocks.popover?.onAdd('add a deposit column'));
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.send.mock.calls[0]?.[0]).toMatchObject({
      canvasId: 'space-1',
      turn: {
        inputKind: 'text',
        content: '',
        quotedComments: [
          {
            quote: 'the pricing table',
            contextBefore: 'before',
            contextAfter: 'after',
            comment: 'add a deposit column',
          },
        ],
      },
      sourceNodeIds: ['note-1'],
      agentBinding: { kind: 'internal' },
    });
    await act(async () => undefined);
    expect(onDismiss).toHaveBeenCalled();
    expect(useChatStore.getState().addQuotedComment).not.toHaveBeenCalled();
  });

  it('does not send a form kept across a visit change, even to the assistant', async () => {
    mocks.target.scopeValid = false;
    await render();
    await act(async () => items()[0]?.click());
    act(() => mocks.popover?.onAdd('add a deposit column'));
    expect(mocks.send).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
  });

  it('is turned off again by choosing a conversation', async () => {
    await render();
    await act(async () => items()[0]?.click());
    await act(async () => items()[1]?.click());
    expect(mocks.popover?.addDisabled).toBe(true);
  });

  it('is not offered for a preview that has no Space', async () => {
    await render({
      ...capture,
      source: { ...capture.source, canvasId: '' },
    } as PreviewCommentCapture);
    expect(items().some((i) => i.textContent === 'spaceAssistant.name')).toBe(
      false,
    );
  });
});
