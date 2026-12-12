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
let container: HTMLDivElement | undefined;

async function destinationFor(spaceAssistant: boolean) {
  let latest: ReturnType<typeof useInkConversationDestination> | undefined;
  function Probe() {
    latest = useInkConversationDestination({
      canvasId: 'space-1',
      hasSelection: true,
      selecting: false,
      selectionSession,
      spaceAssistant,
      conversations,
    });
    return null;
  }
  container = document.createElement('div');
  root = createRoot(container);
  await act(async () => root?.render(<Probe />));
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
    const result = await destinationFor(true);
    expect(result.destination).toEqual<InkDestination>({ kind: 'space' });
    expect(result.loading).toBe(false);
  });

  it('keeps the recent conversation as the default when it is off', async () => {
    getRecent.mockResolvedValue({
      conversation: { nodeId: 'n1', threadId: 't1' },
    });
    const result = await destinationFor(false);
    expect(result.destination).toEqual({
      kind: 'continue',
      nodeId: 'n1',
      threadId: 't1',
    });
  });
});
