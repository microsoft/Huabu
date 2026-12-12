// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  send: vi.fn(),
  canWrite: true,
  picker: null as null | {
    spaceAssistant?: { selected: boolean; onSelect: () => void };
    unresolved?: boolean;
    unavailableReason?: unknown;
    onContinueConversation: (nodeId: string) => void;
  },
  popover: null as null | {
    onAdd: (comment: string) => void;
    onSend?: (comment: string) => void;
    addDisabled?: boolean;
    sendOnly?: boolean;
  },
  target: {} as Record<string, unknown>,
}));

vi.mock('react-i18next', async (original) => ({
  ...((await original()) as object),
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
vi.mock('@/store/acpProfilesStore', () => ({
  getDefaultAgentBinding: () => ({ kind: 'internal' }),
  rememberConversationAgentBinding: vi.fn(),
}));
vi.mock('@/hooks/useCommentDestination', () => ({
  commentDestinationTitle: (item: { title: string }) => item.title,
  useCommentDestination: () => mocks.target,
}));
vi.mock('@/hooks/useAcpProfiles', () => ({
  useAcpProfiles: () => ({
    profiles: [],
    loaded: true,
    error: null,
    refresh: vi.fn(),
  }),
}));
vi.mock('@/store/spaceDocumentStore', async (original) => ({
  ...((await original()) as object),
  useSpaceCanWrite: () => mocks.canWrite,
  useSpaceNodes: () => [
    { id: 'q1', type: 'question', data: { threadId: 't1', label: 'Chart' } },
  ],
}));
vi.mock(
  '@/components/Panels/Canvas/FloatingToolbars/InkAgentDestinationPicker',
  () => ({
    InkAgentDestinationPicker: (props: NonNullable<typeof mocks.picker>) => {
      mocks.picker = props;
      return <div data-picker />;
    },
  }),
);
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

import { useSpaceAssistantStore } from '@/store/spaceAssistantStore';

import { DocumentCommentEditor } from './SelectionCommentAction';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const quote = {
  quote: 'the pricing table',
  contextBefore: 'before',
  contextAfter: 'after',
  source: {
    kind: 'note' as const,
    canvasId: 'space-1',
    nodeId: 'note-1',
    snapshotRevision: 'r1',
  },
};

let root: Root;
let container: HTMLDivElement;
const onDismiss = vi.fn();

async function render(canvasId = 'space-1') {
  await act(async () =>
    root.render(
      <DocumentCommentEditor
        canvasId={canvasId}
        quote={quote}
        position={{ x: 0, y: 0 }}
        onDismiss={onDismiss}
      />,
    ),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.send.mockResolvedValue(true);
  mocks.canWrite = true;
  mocks.picker = null;
  mocks.popover = null;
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
    isCurrent: () => true,
    resolve: () => null,
    choose: vi.fn(),
    rememberStaged: vi.fn(),
    toggleOtherSpaces: vi.fn(),
    retry: vi.fn(),
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useSpaceAssistantStore.setState({ enabled: false, loaded: true });
});

describe('the comment form with the Space Assistant', () => {
  it('offers it when it is on and the Space can be written to, and not otherwise', async () => {
    await render();
    expect(mocks.picker?.spaceAssistant).toBeDefined();
    mocks.canWrite = false;
    await render();
    expect(mocks.picker?.spaceAssistant).toBeUndefined();
    mocks.canWrite = true;
    useSpaceAssistantStore.setState({ enabled: false });
    await render();
    expect(mocks.picker?.spaceAssistant).toBeUndefined();
  });

  it('sends the comment to it with the passage and its node, needing no conversation', async () => {
    await render();
    await act(async () => mocks.picker?.spaceAssistant?.onSelect());
    expect(mocks.picker?.spaceAssistant?.selected).toBe(true);
    expect(mocks.picker?.unresolved).toBe(false);
    expect(mocks.popover?.addDisabled).toBe(false);
    act(() => mocks.popover?.onSend?.('add a deposit column'));
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.send.mock.calls[0]?.[0]).toMatchObject({
      canvasId: 'space-1',
      turn: {
        content: '',
        quotedComments: [
          { quote: 'the pricing table', comment: 'add a deposit column' },
        ],
      },
      sourceNodeIds: ['note-1'],
      agentBinding: { kind: 'internal' },
    });
  });

  it('offers no way to keep the comment for later while it is chosen, and again after it is left', async () => {
    await render();
    expect(mocks.popover?.sendOnly).toBe(false);
    await act(async () => mocks.picker?.spaceAssistant?.onSelect());
    expect(mocks.popover?.sendOnly).toBe(true);
    await act(async () => mocks.picker?.onContinueConversation('q1'));
    expect(mocks.popover?.sendOnly).toBe(false);
  });

  it('is left by choosing a conversation', async () => {
    await render();
    await act(async () => mocks.picker?.spaceAssistant?.onSelect());
    await act(async () => mocks.picker?.onContinueConversation('q1'));
    expect(mocks.picker?.spaceAssistant?.selected).toBe(false);
    expect(mocks.popover?.addDisabled).toBe(true);
  });

  it('keeps the form until the Server has the comment, and lets it be sent again if not', async () => {
    let answer: (accepted: boolean) => void = () => undefined;
    mocks.send.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        answer = resolve;
      }),
    );
    await render();
    await act(async () => mocks.picker?.spaceAssistant?.onSelect());
    act(() => mocks.popover?.onSend?.('add a deposit column'));
    // A second press while the first is out sends nothing more.
    act(() => mocks.popover?.onSend?.('add a deposit column'));
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(onDismiss).not.toHaveBeenCalled();
    await act(async () => answer(false));
    expect(onDismiss).not.toHaveBeenCalled();
    act(() => mocks.popover?.onSend?.('add a deposit column'));
    expect(mocks.send).toHaveBeenCalledTimes(2);
    await act(async () => undefined);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('sends an unchanged comment again under the same request id, and a changed one under a new one', async () => {
    mocks.send.mockResolvedValue(false);
    await render();
    await act(async () => mocks.picker?.spaceAssistant?.onSelect());
    act(() => mocks.popover?.onSend?.('add a column'));
    await act(async () => undefined);
    act(() => mocks.popover?.onSend?.('add a column'));
    await act(async () => undefined);
    act(() => mocks.popover?.onSend?.('add two columns'));
    const ids = mocks.send.mock.calls.map((call) => call[0].requestId);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
  });
});
