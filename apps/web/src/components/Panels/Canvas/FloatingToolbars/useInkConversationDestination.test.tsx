// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  useInkConversationDestination,
  type InkDestination,
} from './useInkConversationDestination';

const getRecent = vi.hoisted(() => vi.fn());
vi.mock('@/api/canvas', () => ({ getRecentCanvasConversation: getRecent }));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const selectionSession = {};
const conversations = [
  { nodeId: 'n1', threadId: 't1', available: true, inkCompatible: true },
  { nodeId: 'n2', threadId: 't2', available: true, inkCompatible: true },
];
let root: Root | undefined;
let latest: ReturnType<typeof useInkConversationDestination> | undefined;

function Probe({ spaceAssistant }: { spaceAssistant: boolean }) {
  latest = useInkConversationDestination({
    canvasId: 'space-1',
    hasSelection: true,
    selecting: false,
    selectionSession,
    spaceAssistant,
    conversations,
    sourceNodes: [],
  });
  return null;
}

async function render(spaceAssistant: boolean) {
  if (!root) root = createRoot(document.createElement('div'));
  await act(async () =>
    root?.render(<Probe spaceAssistant={spaceAssistant} />),
  );
  await act(async () => undefined);
  return latest as NonNullable<typeof latest>;
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  vi.clearAllMocks();
});

describe('useInkConversationDestination', () => {
  it('defaults to the Space Assistant when it is on, even with a recent conversation', async () => {
    getRecent.mockResolvedValue({
      conversation: { nodeId: 'n1', threadId: 't1' },
    });
    const result = await render(true);
    expect(result.destination).toEqual<InkDestination>({ kind: 'space' });
    expect(result.loading).toBe(false);
  });

  it('does not wait for the recent conversation, and is not undone when that lookup fails', async () => {
    getRecent.mockRejectedValue(new Error('recency endpoint down'));
    const result = await render(true);
    expect(result.destination).toEqual<InkDestination>({ kind: 'space' });
    expect(result.confirming).toBe(false);
    expect(result.error).toBeNull();
  });

  it('keeps the recent conversation as the default when it is off', async () => {
    getRecent.mockResolvedValue({
      conversation: { nodeId: 'n1', threadId: 't1' },
    });
    const result = await render(false);
    expect(result.destination).toEqual({
      kind: 'continue',
      nodeId: 'n1',
      threadId: 't1',
    });
  });

  it('follows the setting when it loads late or is turned off', async () => {
    getRecent.mockResolvedValue({
      conversation: { nodeId: 'n1', threadId: 't1' },
    });
    expect((await render(false)).destination.kind).toBe('continue');
    expect((await render(true)).destination.kind).toBe('space');
    // Turned off while the destination was the Space Assistant: it is not kept.
    expect((await render(false)).destination.kind).toBe('continue');
  });
});
