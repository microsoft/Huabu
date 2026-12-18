// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { getRecentCanvasConversation } from '@/api/canvas';

import { useInkConversationDestination } from './useInkConversationDestination';

import type * as CanvasApi from '@/api/canvas';

vi.mock('@/api/canvas', async (original) => ({
  ...(await original<typeof CanvasApi>()),
  getRecentCanvasConversation: vi.fn(),
}));

const conversations = [
  { nodeId: 'a', threadId: 'ta', available: true, inkCompatible: true },
  { nodeId: 'b', threadId: 'tb', available: true, inkCompatible: true },
  { nodeId: 'ask', threadId: 'task', available: true, inkCompatible: false },
];
const by = (threadId: string) => ({
  data: { agentSources: [{ threadId, kind: 'update', at: 1 }] },
});

let root: Root;
let host: HTMLDivElement;
let current: ReturnType<typeof useInkConversationDestination>;
const defaultSession = {};

function Harness({
  sourceNodes,
  selectionSession = defaultSession,
  candidates = conversations,
}: {
  sourceNodes: readonly { data?: unknown }[];
  selectionSession?: object;
  candidates?: typeof conversations;
}) {
  current = useInkConversationDestination({
    canvasId: 'space',
    hasSelection: true,
    selecting: false,
    selectionSession,
    spaceAssistant: false,
    conversations: candidates,
    sourceNodes,
  });
  return null;
}

async function open(sourceNodes: readonly { data?: unknown }[]) {
  await act(async () => root.render(<Harness sourceNodes={sourceNodes} />));
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.mocked(getRecentCanvasConversation).mockReset();
  vi.mocked(getRecentCanvasConversation).mockResolvedValue({
    conversation: { nodeId: 'b', threadId: 'tb' },
  });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it('defaults to the conversation the selected nodes agree on', async () => {
  await open([by('ta'), by('ta'), {}]);
  expect(current.destination).toEqual({
    kind: 'continue',
    nodeId: 'a',
    threadId: 'ta',
  });
});

it('leaves selected nodes that name different conversations to the recent one', async () => {
  await open([by('ta'), by('tb'), by('ta')]);
  expect(current.destination).toMatchObject({ nodeId: 'b', threadId: 'tb' });
});

it('ignores a producer that cannot take ink', async () => {
  await open([by('task')]);
  expect(current.destination).toMatchObject({ nodeId: 'b', threadId: 'tb' });
});

it('uses the recent conversation when no selected node has a producer', async () => {
  await open([{}]);
  expect(current.destination).toMatchObject({ nodeId: 'b' });
});

it('keeps the producer when the recent-conversation lookup fails', async () => {
  vi.mocked(getRecentCanvasConversation).mockRejectedValue(new Error('down'));
  await open([by('ta')]);
  expect(current.destination).toMatchObject({ nodeId: 'a', threadId: 'ta' });
  expect(current.confirming).toBe(false);
  expect(current.error).toBeNull();
});

it('passes over a producer that is running or unavailable', async () => {
  const busy = conversations.map((item) =>
    item.nodeId === 'a' ? { ...item, available: false } : item,
  );
  await act(async () =>
    root.render(<Harness sourceNodes={[by('ta')]} candidates={busy} />),
  );
  expect(current.destination).toMatchObject({ nodeId: 'b', threadId: 'tb' });
});

it('keeps a manual choice when the selection is unchanged', async () => {
  await open([by('ta')]);
  act(() => current.choose({ kind: 'continue', nodeId: 'b', threadId: 'tb' }));
  await open([by('ta')]);
  expect(current.destination).toMatchObject({ nodeId: 'b' });
});

it('resets to the new default when the selection changes', async () => {
  await open([by('ta')]);
  act(() => current.choose({ kind: 'continue', nodeId: 'b', threadId: 'tb' }));
  await act(async () =>
    root.render(<Harness sourceNodes={[by('tb')]} selectionSession={{}} />),
  );
  expect(current.destination).toMatchObject({ nodeId: 'b' });
  await act(async () =>
    root.render(<Harness sourceNodes={[by('ta')]} selectionSession={{}} />),
  );
  expect(current.destination).toMatchObject({ nodeId: 'a' });
});
