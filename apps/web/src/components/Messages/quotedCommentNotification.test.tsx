// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ToastContainer } from '@/components/Common/Toast';
import useCanvasStore from '@/store/canvasStore';
import { useChatStore } from '@/store/chatStore';
import { useCommentDestinationMemory } from '@/store/commentDestinationMemory';
import { usePanelStore } from '@/store/panelStore';
import { createEmptyWorkspace } from '@/store/previewWorkspace/model';
import { usePreviewWorkspaceStore } from '@/store/previewWorkspace/store';
import { useWorkspaceStore } from '@/store/workspaceStore';

import {
  revealQuotedCommentDraft,
  revealSentQuotedComment,
  type QuotedCommentDestinationTarget,
} from './quotedCommentNotification';

import type * as ReactI18Next from 'react-i18next';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactI18Next>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

function trackActiveSubscriptions() {
  let chatCount = 0;
  let canvasCount = 0;
  let memoryCount = 0;

  const origChatSub = useChatStore.subscribe.bind(useChatStore);
  const origCanvasSub = useCanvasStore.subscribe.bind(useCanvasStore);
  const origMemorySub = useCommentDestinationMemory.subscribe.bind(
    useCommentDestinationMemory,
  );

  const chatSpy = vi
    .spyOn(useChatStore, 'subscribe')
    .mockImplementation((listener) => {
      chatCount += 1;
      const unsub = origChatSub(listener);
      return () => {
        chatCount -= 1;
        unsub();
      };
    });
  const canvasSpy = vi
    .spyOn(useCanvasStore, 'subscribe')
    .mockImplementation((listener) => {
      canvasCount += 1;
      const unsub = origCanvasSub(listener);
      return () => {
        canvasCount -= 1;
        unsub();
      };
    });
  const memorySpy = vi
    .spyOn(useCommentDestinationMemory, 'subscribe')
    .mockImplementation((listener) => {
      memoryCount += 1;
      const unsub = origMemorySub(listener);
      return () => {
        memoryCount -= 1;
        unsub();
      };
    });

  return {
    counts: () => ({ chatCount, canvasCount, memoryCount }),
    restore: () => {
      chatSpy.mockRestore();
      canvasSpy.mockRestore();
      memorySpy.mockRestore();
    },
  };
}

let container: HTMLElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(<ToastContainer />));

  useCanvasStore.setState({
    canvasId: 'space-1',
    isLoading: false,
    pendingForkThreadIds: {},
    nodes: [
      {
        id: 'agent-1',
        type: 'question',
        position: { x: 0, y: 0 },
        data: { label: 'Agent 1', threadId: 'thread-1' },
      },
      {
        id: 'agent-2',
        type: 'question',
        position: { x: 0, y: 0 },
        data: { label: 'Agent 2', threadId: 'thread-2' },
      },
    ],
  });
  useWorkspaceStore.setState({
    workspaceId: 'ws-1',
    workspacePath: '/ws-1',
    isSyncing: false,
  });
  useCommentDestinationMemory.setState({ scope: {} });
  usePanelStore.setState({ isRightCollapsed: true });
  usePreviewWorkspaceStore.setState({
    canvasId: 'space-1',
    workspace: createEmptyWorkspace('g1'),
  });
  useChatStore.setState({ threadsById: {}, threadMap: {} });
});

afterEach(() => {
  act(() => vi.runAllTimers());
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function makeAgentDestination(
  nodeId: string,
  threadId: string,
  title: string,
): QuotedCommentDestinationTarget {
  return {
    kind: 'agent',
    title,
    view: {
      presentationAnchor: { canvasId: 'space-1', nodeId },
      conversationOwner: { canvasId: 'space-1', nodeId, threadId },
    },
  };
}

describe('quotedCommentNotification toast lifecycle cleanup', () => {
  it('unsubscribes all store listeners when a sent comment toast auto-expires after 5 seconds', () => {
    const tracker = trackActiveSubscriptions();
    try {
      act(() => {
        revealSentQuotedComment(
          makeAgentDestination('agent-1', 'thread-1', 'Agent 1'),
        );
        revealSentQuotedComment(
          makeAgentDestination('agent-2', 'thread-2', 'Agent 2'),
        );
      });
      expect(document.querySelectorAll('[role="status"]')).toHaveLength(2);
      expect(tracker.counts()).toEqual({
        chatCount: 2,
        canvasCount: 2,
        memoryCount: 2,
      });

      act(() => vi.advanceTimersByTime(5_000));

      expect(document.querySelectorAll('[role="status"]')).toHaveLength(0);
      expect(tracker.counts()).toEqual({
        chatCount: 0,
        canvasCount: 0,
        memoryCount: 0,
      });
    } finally {
      tracker.restore();
    }
  });

  it('unsubscribes all store listeners on manual × dismissal for both sent and draft comment toasts and handles same-thread replacement idempotently', () => {
    useChatStore.getState().addQuotedComment('thread-1', {
      quote: 'selected text',
      contextBefore: '',
      contextAfter: '',
      comment: 'please check',
    });

    const tracker = trackActiveSubscriptions();
    try {
      const dest1 = makeAgentDestination('agent-1', 'thread-1', 'Agent 1');
      const dest2 = makeAgentDestination('agent-2', 'thread-2', 'Agent 2');

      // Replacing same destination key cleans up the earlier notification immediately.
      act(() => {
        revealQuotedCommentDraft(dest1);
        revealQuotedCommentDraft(dest1);
        revealSentQuotedComment(dest2);
      });
      expect(document.querySelectorAll('[role="status"]')).toHaveLength(2);
      expect(tracker.counts()).toEqual({
        chatCount: 2,
        canvasCount: 2,
        memoryCount: 2,
      });

      // Manually click × on both toasts.
      const closeButtons = document.querySelectorAll<HTMLButtonElement>(
        '[role="status"] button[aria-label]',
      );
      expect(closeButtons).toHaveLength(2);
      act(() => {
        closeButtons.forEach((btn) => btn.click());
      });

      expect(document.querySelectorAll('[role="status"]')).toHaveLength(0);
      expect(tracker.counts()).toEqual({
        chatCount: 0,
        canvasCount: 0,
        memoryCount: 0,
      });
    } finally {
      tracker.restore();
    }
  });
});
