// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { createInstance } from 'i18next';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as artifactApi from '@/api/artifact';
import * as canvasApi from '@/api/canvas';
import * as toastApi from '@/components/Common/Toast';
import { useSidebarSelectionStore } from '@/components/Panels/sidebarMultiSelection';
import { ChatSessionProvider } from '@/hooks/useChatSession';
import en from '@/i18n/resources/en/common.json';
import zh from '@/i18n/resources/zh-CN/common.json';
import useCanvasStore from '@/store/canvasStore';
import {
  selectThreadPendingAttachments,
  selectThreadExcludeCanvasSelection,
  useChatStore,
} from '@/store/chatStore';
import { useGesturePreviewStore } from '@/store/gesturePreviewStore';
import { usePanelStore } from '@/store/panelStore';
import { useSpaceDocumentStore } from '@/store/spaceDocumentStore';
import { useWorkspaceStore } from '@/store/workspaceStore';

import { ChatContextSources } from './ChatContextSources';
import { ChatInput } from './ChatInput';

import type { ChatSession } from '@/hooks/useChatSession';
import type { ChatAttachment } from '@huabu/shared';
import type { Node } from '@xyflow/react';

vi.mock('@/components/Nodes/NodeRef/NodeRef', () => ({
  NodeRef: ({ nodeId }: { nodeId: string }) => <span>{nodeId}</span>,
}));
vi.mock('./ContextUsageRing', () => ({ ContextUsageRing: () => null }));

const translations = createInstance();
void translations.init({
  lng: 'en',
  fallbackLng: 'en',
  resources: { en: { translation: en }, 'zh-CN': { translation: zh } },
});
const session: ChatSession = {
  canvasId: 'canvas-test',
  ownerCanvasId: 'canvas-test',
  threadId: 'thread-test',
  conversationView: null,
};
const excerpt = {
  type: 'text',
  source: 'excerpt',
  content: 'The exact passage selected by the user',
  originNodeId: 'note-1',
} satisfies ChatAttachment;
let root: Root;
let container: HTMLDivElement;

function node(id: string, options: Partial<Node> = {}): Node {
  return {
    id,
    type: 'note',
    position: { x: 0, y: 0 },
    data: { label: id },
    ...options,
  };
}

function setNodes(nodes: Node[]) {
  act(() => useCanvasStore.getState()._setStateRaw({ nodes }));
}

function render({
  owner = session,
  adjacentNodeSourceId,
  adjacentNodeSourceCanvasId,
  onCommit = vi.fn(),
  onActionComplete = vi.fn(),
}: {
  owner?: ChatSession;
  adjacentNodeSourceId?: string;
  adjacentNodeSourceCanvasId?: string;
  onCommit?: () => void;
  onActionComplete?: () => void;
} = {}) {
  act(() =>
    root.render(
      <I18nextProvider i18n={translations}>
        <ChatSessionProvider value={owner}>
          <ChatContextSources
            adjacentNodeSourceId={adjacentNodeSourceId}
            adjacentNodeSourceCanvasId={adjacentNodeSourceCanvasId}
            onCommit={onCommit}
            onActionComplete={onActionComplete}
          />
        </ChatSessionProvider>
      </I18nextProvider>,
    ),
  );
}

function button(label: string): HTMLButtonElement {
  const element = [...container.querySelectorAll('button')].find(
    (candidate) =>
      candidate.getAttribute('aria-label') === label ||
      candidate.textContent === label,
  );
  if (!element) throw new Error(`Missing button: ${label}`);
  return element;
}

beforeEach(() => {
  void translations.changeLanguage('en');
  useChatStore.setState({ threadsById: {}, selectionAttachment: null });
  useCanvasStore.getState()._setStateRaw({
    canvasId: session.canvasId,
    nodes: [],
    edges: [],
  });
  useGesturePreviewStore.setState({ sketchStrokeSelection: {} });
  usePanelStore.setState({ isStudio: false });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe('ChatContextSources', () => {
  function renderComposer() {
    const submit = vi.fn();
    act(() =>
      root.render(
        <I18nextProvider i18n={translations}>
          <ChatSessionProvider value={session}>
            <ChatInput
              value="Compare"
              onChange={vi.fn()}
              onSubmit={submit}
              onStop={vi.fn()}
              mode="ask"
            />
          </ChatSessionProvider>
        </I18nextProvider>,
      ),
    );
    const input = container.querySelector('textarea');
    const send = container.querySelector<HTMLButtonElement>(
      'button[type=submit]',
    );
    if (!input || !send) throw new Error('Missing composer controls');
    const paste = (...files: File[]) => {
      const event = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', {
        value: {
          items: files.map((file) => ({ kind: 'file', getAsFile: () => file })),
        },
      });
      act(() => {
        input.dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(true);
    };
    return { input, send, submit, paste };
  }

  it('reserves slots across pastes, blocks early sends and ignores a removed upload finishing late', async () => {
    const files = ['a', 'b', 'c'].map(
      (value) => new File([value], 'image.png', { type: 'image/png' }),
    );
    const finish: ((url: string) => void)[] = [];
    const uploads = vi
      .spyOn(artifactApi, 'uploadImage')
      .mockImplementation(() => new Promise((resolve) => finish.push(resolve)));
    vi.spyOn(URL, 'createObjectURL').mockImplementation(
      (blob) => `blob:${files.findIndex((file) => file === blob)}`,
    );
    const revoke = vi
      .spyOn(URL, 'revokeObjectURL')
      .mockImplementation(() => {});
    const { input, send, submit, paste } = renderComposer();
    paste(files[0], files[1]);
    paste(files[2]);
    const images = () =>
      Array.from(container.querySelectorAll('img'), (image) =>
        image.getAttribute('src'),
      );
    expect(images()).toEqual(['blob:0', 'blob:1', 'blob:2']);
    const progress = () =>
      Array.from(container.querySelectorAll('[role=progressbar]'), (el) =>
        el.getAttribute('aria-valuenow'),
      );
    expect(progress()).toEqual([null, null, null]);
    act(() => {
      uploads.mock.calls[1][2]?.(0.75);
      uploads.mock.calls[0][2]?.(0.25);
      uploads.mock.calls[2][2]?.(1);
    });
    expect(progress()).toEqual(['25', '75', null]);
    expect(container.querySelector('[data-loading-spinner]')).toBeNull();
    expect(send.disabled).toBe(true);
    act(() => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    expect(submit).not.toHaveBeenCalled();
    await act(async () => {
      finish[2]('c.png');
    });
    act(() => button('Remove attachment').click());
    expect(progress()).toEqual(['75']);
    await act(async () => {
      finish[0]('a.png');
      finish[1]('b.png');
    });
    expect(images()).toEqual([
      '/api/canvas/canvas-test/artifact/b.png',
      '/api/canvas/canvas-test/artifact/c.png',
    ]);
    expect(revoke).toHaveBeenCalledWith('blob:0');
    expect(progress()).toEqual([]);
    expect(send.disabled).toBe(false);
    for (const image of container.querySelectorAll('img')) {
      act(() => image.click());
      expect(
        document.querySelector('[role=dialog] img')?.getAttribute('src'),
      ).toBe(image.getAttribute('src'));
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      });
      expect(document.querySelector('[role=dialog]')).toBeNull();
    }
    expect(submit).not.toHaveBeenCalled();
  });

  it('keeps a failed original previewable and retries the same file in place', async () => {
    const file = new File(['original'], 'image.png', { type: 'image/png' });
    let finishRetry: ((url: string) => void) | undefined;
    const upload = vi
      .spyOn(artifactApi, 'uploadImage')
      .mockImplementationOnce(async (_file, _canvas, onProgress) => {
        onProgress?.(0.8);
        throw new Error('Offline');
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishRetry = resolve;
          }),
      );
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:original');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const { paste, send } = renderComposer();
    await act(async () => {
      paste(file);
    });
    expect(send.disabled).toBe(true);
    expect(container.querySelector('[role=progressbar]')).toBeNull();
    act(() => button('Preview image: image.png').click());
    const labelId = document
      .querySelector('[role=dialog]')
      ?.getAttribute('aria-labelledby');
    const label = labelId && document.getElementById(labelId);
    expect(label).toMatchObject({ hidden: true, textContent: 'image.png' });
    expect(
      document.querySelector('[role=dialog] img')?.getAttribute('src'),
    ).toBe('blob:original');
    act(() =>
      document
        .querySelector<HTMLButtonElement>('[role=dialog] button')
        ?.click(),
    );
    expect(document.querySelector('[role=dialog]')).toBeNull();
    await new Promise(requestAnimationFrame);
    await act(async () => {
      const retry = button('Retry');
      retry.focus();
      expect(document.activeElement).toBe(retry);
      retry.click();
    });
    expect(document.activeElement).toBe(container.querySelector('textarea'));
    expect(upload).toHaveBeenLastCalledWith(
      file,
      session.ownerCanvasId,
      expect.any(Function),
    );
    expect(
      container
        .querySelector('[role=progressbar]')
        ?.getAttribute('aria-valuenow'),
    ).toBeNull();
    act(() => {
      upload.mock.calls[1][2]?.(1);
    });
    expect(send.disabled).toBe(true);
    expect(container.querySelector('[role=progressbar]')).not.toBeNull();
    await act(async () => {
      finishRetry?.('saved.png');
    });
    expect(
      selectThreadPendingAttachments(useChatStore.getState(), session.threadId),
    ).toEqual([
      { type: 'image', source: 'upload', label: 'image.png', url: 'saved.png' },
    ]);
    expect(send.disabled).toBe(false);
  });

  it('does not offer parent selection, adjacent previews or global excerpts to a child conversation', () => {
    setNodes([node('parent-note', { selected: true }), node('adjacent')]);
    useChatStore.setState({ selectionAttachment: excerpt });
    render({
      owner: {
        ...session,
        ownerCanvasId: 'child',
        conversationView: {
          presentationAnchor: { canvasId: 'child', nodeId: 'agent' },
          conversationOwner: {
            canvasId: 'child',
            nodeId: 'agent',
            threadId: session.threadId,
          },
        },
      },
      adjacentNodeSourceId: 'adjacent',
    });
    expect(container.querySelector('[data-chat-context-sources]')).toBeNull();
    expect(useChatStore.getState().selectionAttachment).toBe(excerpt);
  });

  it('makes pinned and uploaded preview text focusable separately from removal', () => {
    useChatStore.getState().addPendingAttachment(session.threadId, excerpt);
    useChatStore.getState().addPendingAttachment(session.threadId, {
      type: 'file',
      source: 'upload',
      filename: 'notes.md',
      content: 'Uploaded text',
    });
    render();
    const previews = container.querySelectorAll<HTMLElement>(
      '[data-context-attachment] [tabindex="0"]:not(button)',
    );
    expect(previews).toHaveLength(2);
    act(() => previews[0].focus());
    expect(document.activeElement).toBe(previews[0]);
    expect(previews[0].getAttribute('aria-label')).toBe(excerpt.content);
    expect(previews[1].getAttribute('aria-label')).toBe('notes.md');
    expect(
      container.querySelectorAll('button[aria-label="Remove attachment"]'),
    ).toHaveLength(2);
  });

  it('renders nothing when no explicit context is available', () => {
    render();
    expect(container.childElementCount).toBe(0);
  });

  it('shows an automatic excerpt as included before the selected-node summary', () => {
    setNodes([
      node('note-1', { selected: true }),
      node('note-2', { selected: true }),
    ]);
    useChatStore.getState().setSelectionAttachment(excerpt);
    render();
    const included = container.querySelector('[role="group"]');
    expect(included?.getAttribute('aria-label')).toBe(
      'Included with your message',
    );
    expect(included?.textContent).toContain(excerpt.content);
    expect(container.textContent).toContain('2 selected nodes');
    expect(container.textContent?.indexOf(excerpt.content)).toBeLessThan(
      container.textContent?.indexOf('2 selected nodes') ?? -1,
    );
    expect(container.querySelector('.border-dashed')).toBeNull();
    expect(
      selectThreadPendingAttachments(useChatStore.getState(), session.threadId),
    ).toEqual([]);
    expect(button('Pin this excerpt to this chat').type).toBe('button');
    expect(button('Pin this excerpt to this chat').textContent).toBe(
      excerpt.content,
    );
    expect(
      button('Pin this excerpt to this chat').querySelector('svg.lucide-pin'),
    ).not.toBeNull();
    expect(
      container.querySelectorAll('svg:not(.lucide-pin):not(.lucide-x)'),
    ).toHaveLength(0);
    expect(included?.textContent).not.toContain('Plus');
    expect(
      container.querySelectorAll('[data-context-attachment] button'),
    ).toHaveLength(1);
  });

  it('pins the full excerpt to this thread without losing subsequent selections', () => {
    useChatStore.getState().setSelectionAttachment(excerpt);
    const onCommit = vi.fn();
    render({ onCommit });
    act(() => button('Pin this excerpt to this chat').click());
    expect(useChatStore.getState().selectionAttachment).toBeNull();
    expect(
      selectThreadPendingAttachments(useChatStore.getState(), session.threadId),
    ).toEqual([excerpt]);
    expect(onCommit).toHaveBeenCalledOnce();
    expect(container.textContent).toContain(excerpt.content);
    expect(
      container.querySelector('[aria-label="Pin this excerpt to this chat"]'),
    ).toBeNull();
    expect(
      container
        .querySelector('[data-context-attachment] button')
        ?.getAttribute('aria-label'),
    ).toBe('Remove attachment');
    expect(
      container.querySelectorAll('[data-context-attachment] button'),
    ).toHaveLength(1);

    act(() =>
      useChatStore
        .getState()
        .setSelectionAttachment({ ...excerpt, content: 'Next passage' }),
    );
    expect(
      container.querySelectorAll('[data-context-attachment]'),
    ).toHaveLength(2);
    render({ owner: { ...session, threadId: 'other-thread' } });
    expect(container.textContent).toContain('Next passage');
    expect(container.textContent).not.toContain(excerpt.content);
  });

  it('omits and restores selection for this thread without changing Canvas selection or attachments', () => {
    setNodes([
      node('selected', { selected: true }),
      node('ink', { type: 'sketch' }),
    ]);
    useGesturePreviewStore.setState({
      sketchStrokeSelection: { ink: ['stroke-1'] },
    });
    useChatStore.getState().addPendingAttachment(session.threadId, excerpt);
    const onActionComplete = vi.fn();
    const onCommit = vi.fn();
    render({ onActionComplete, onCommit });
    const nodes = useCanvasStore.getState().nodes;
    const strokes = useGesturePreviewStore.getState().sketchStrokeSelection;
    const excludeLabel = 'Exclude from this message';
    const restoreLabel = 'Include in this message';
    act(() => button(excludeLabel).click());
    expect(
      selectThreadExcludeCanvasSelection(
        useChatStore.getState(),
        session.threadId,
      ),
    ).toBe(true);
    expect(container.textContent).toContain('2 selected nodes');
    expect(
      container.querySelector('[data-context-selection] .line-through'),
    ).toBeNull();
    expect(
      button(restoreLabel).querySelector('svg.lucide-plus'),
    ).not.toBeNull();
    expect(button(restoreLabel).textContent).toBe('2 selected nodes');
    expect(button(restoreLabel).classList.contains('border-dashed')).toBe(true);
    expect(button(restoreLabel).classList.contains('bg-transparent')).toBe(
      true,
    );
    expect(
      container.querySelector('[data-context-selection] svg.lucide-x'),
    ).toBeNull();
    expect(useCanvasStore.getState().nodes).toBe(nodes);
    expect(useGesturePreviewStore.getState().sketchStrokeSelection).toBe(
      strokes,
    );
    expect(
      selectThreadPendingAttachments(useChatStore.getState(), session.threadId),
    ).toEqual([excerpt]);
    expect(onActionComplete).toHaveBeenCalledOnce();
    expect(onCommit).not.toHaveBeenCalled();

    render({ owner: { ...session, threadId: 'other-thread' } });
    expect(button(excludeLabel)).toBeDefined();
    expect(container.querySelector('.line-through')).toBeNull();
    render();
    act(() => button(restoreLabel).click());
    expect(
      selectThreadExcludeCanvasSelection(
        useChatStore.getState(),
        session.threadId,
      ),
    ).toBe(false);
    expect(container.querySelector('.line-through')).toBeNull();
    expect(
      container.querySelector('[data-context-selection] svg.lucide-plus'),
    ).toBeNull();
    expect(button(excludeLabel).querySelector('svg.lucide-x')).not.toBeNull();
  });

  it('allows explicitly adding a selected adjacent node when automatic selection is excluded', () => {
    setNodes([node('Adjacent note', { selected: true })]);
    render({ adjacentNodeSourceId: 'Adjacent note' });
    expect(container.querySelector('.border-dashed')).toBeNull();
    act(() => button('Exclude from this message').click());
    expect(button('Include in this message').className).toBe(
      button('Add Adjacent note').className,
    );
    act(() => button('Add Adjacent note').click());
    expect(
      selectThreadPendingAttachments(useChatStore.getState(), session.threadId),
    ).toEqual([
      {
        type: 'text',
        source: 'selection',
        originNodeId: 'Adjacent note',
        label: 'Adjacent note',
      },
    ]);
    expect(
      selectThreadExcludeCanvasSelection(
        useChatStore.getState(),
        session.threadId,
      ),
    ).toBe(true);
  });

  it('offers one leading action: pin the temporary excerpt, then remove it', () => {
    useChatStore.getState().setSelectionAttachment(excerpt);
    const onCommit = vi.fn();
    const onActionComplete = vi.fn();
    render({ onCommit, onActionComplete });
    expect(
      container.querySelector('[aria-label="Remove attachment"]'),
    ).toBeNull();
    act(() => button('Pin this excerpt to this chat').click());
    expect(onActionComplete).toHaveBeenCalledOnce();
    act(() => button('Remove attachment').click());
    expect(useChatStore.getState().selectionAttachment).toBeNull();
    expect(
      selectThreadPendingAttachments(useChatStore.getState(), session.threadId),
    ).toEqual([]);
    expect(onCommit).toHaveBeenCalledTimes(2);
    expect(onActionComplete).toHaveBeenCalledTimes(2);
    expect(container.childElementCount).toBe(0);
  });

  it('offers an adjacent node outside the included group until explicitly added', () => {
    setNodes([node('Adjacent note')]);
    const onCommit = vi.fn();
    const onActionComplete = vi.fn();
    render({
      adjacentNodeSourceId: 'Adjacent note',
      onCommit,
      onActionComplete,
    });
    expect(container.querySelector('[role="group"]')).toBeNull();
    expect(
      selectThreadPendingAttachments(useChatStore.getState(), session.threadId),
    ).toEqual([]);
    const add = button('Add Adjacent note');
    expect(add.type).toBe('button');
    expect(add.textContent).toBe('Adjacent note');
    expect(add.querySelector('svg.lucide-plus')).not.toBeNull();
    expect(add.classList.contains('border-dashed')).toBe(true);
    expect(add.classList.contains('bg-transparent')).toBe(true);
    expect(add.classList.contains('px-1.5')).toBe(true);
    act(() => add.click());
    expect(
      selectThreadPendingAttachments(useChatStore.getState(), session.threadId),
    ).toEqual([
      {
        type: 'text',
        source: 'selection',
        originNodeId: 'Adjacent note',
        label: 'Adjacent note',
      },
    ]);
    expect(container.querySelector('[role="group"]')?.textContent).toContain(
      'Adjacent note',
    );
    expect(container.querySelector('svg.lucide-plus')).toBeNull();
    expect(container.querySelector('svg.lucide-x')).not.toBeNull();
    expect(container.textContent).not.toContain('Add Adjacent note');
    expect(onCommit).toHaveBeenCalledOnce();
    expect(onActionComplete).toHaveBeenCalledOnce();

    act(() => button('Remove attachment').click());
    expect(onActionComplete).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="group"]')).toBeNull();
    expect(button('Add Adjacent note')).toBeDefined();
  });

  it.each([{ label: '' }, {}, { label: 42 }])(
    'preserves the adjacent candidate fallback when adding node data %j',
    (data) => {
      setNodes([node('untitled-node', { data })]);
      render({ adjacentNodeSourceId: 'untitled-node' });
      act(() => button('Add Untitled').click());
      expect(
        selectThreadPendingAttachments(
          useChatStore.getState(),
          session.threadId,
        ),
      ).toEqual([
        {
          type: 'text',
          source: 'selection',
          originNodeId: 'untitled-node',
          label: 'Untitled',
        },
      ]);
      expect(
        container.querySelector('[data-context-attachment]')?.textContent,
      ).toBe('Untitled');
    },
  );

  it('keeps the Canvas summary after excerpts, attachments and the adjacent candidate', () => {
    setNodes([node('selected', { selected: true }), node('Adjacent note')]);
    useChatStore.getState().setSelectionAttachment(excerpt);
    useChatStore.getState().addPendingAttachment(session.threadId, {
      type: 'file',
      source: 'upload',
      filename: 'notes.md',
    });
    render({ adjacentNodeSourceId: 'Adjacent note' });
    expect(container.textContent).toBe(
      `${excerpt.content}notes.mdAdjacent note1 selected node`,
    );
    expect(button('Add Adjacent note').closest('[role="group"]')).toBeNull();
    act(() => button('Add Adjacent note').click());
    expect(container.textContent).toBe(
      `${excerpt.content}notes.mdAdjacent note1 selected node`,
    );
  });

  it('does not offer nodes already selected through a Frame and excludes the anchor recursively', () => {
    setNodes([
      node('frame', { type: 'frame', selected: true }),
      node('child', { parentId: 'frame', selected: true }),
      node('question', { type: 'question', parentId: 'frame', selected: true }),
      node('ink', { type: 'sketch', parentId: 'frame' }),
    ]);
    useGesturePreviewStore.setState({
      sketchStrokeSelection: { ink: ['stroke-1'] },
    });
    const owner: ChatSession = {
      ...session,
      conversationView: {
        presentationAnchor: { canvasId: session.canvasId, nodeId: 'question' },
        conversationOwner: {
          canvasId: session.canvasId,
          nodeId: 'question',
          threadId: session.threadId,
        },
      },
    };
    render({ owner, adjacentNodeSourceId: 'child' });
    expect(container.textContent).toContain('3 selected nodes');
    expect(container.textContent).not.toContain('Add child');
    const summary = container.querySelector('[tabindex="0"]');
    expect(summary?.getAttribute('aria-label')).toBe(
      '3 selected sources: frame, child, ink',
    );

    setNodes([node('question', { type: 'question', selected: true })]);
    expect(container.childElementCount).toBe(0);
  });

  it('counts partial Sketch selections but not stale or non-Sketch stroke entries', () => {
    setNodes([node('ink', { type: 'sketch' }), node('note')]);
    useGesturePreviewStore.setState({
      sketchStrokeSelection: {
        ink: ['stroke-1'],
        missing: ['stroke-2'],
        note: ['stroke-3'],
      },
    });
    render();
    expect(container.textContent).toContain('1 selected node');
    act(() => useGesturePreviewStore.setState({ sketchStrokeSelection: {} }));
    expect(container.childElementCount).toBe(0);
  });

  it('does not display selection or a candidate from another Canvas', () => {
    setNodes([node('selected', { selected: true })]);
    render({
      owner: {
        ...session,
        canvasId: 'another-canvas',
        ownerCanvasId: 'another-canvas',
      },
      adjacentNodeSourceId: 'selected',
    });
    expect(container.childElementCount).toBe(0);
  });

  it('keeps uploaded image previews and removes only the current thread attachment', () => {
    const image: ChatAttachment = {
      type: 'image',
      source: 'upload',
      url: 'https://example.test/image.png',
      label: 'Diagram',
    };
    useChatStore.getState().addPendingAttachment(session.threadId, image);
    useChatStore.getState().addPendingAttachment('other-thread', excerpt);
    const onCommit = vi.fn();
    render({ onCommit });
    expect(container.querySelector('img')?.getAttribute('src')).toBe(image.url);
    expect(container.querySelector('img')?.getAttribute('alt')).toBe('Diagram');
    act(() => button('Remove attachment').click());
    expect(
      selectThreadPendingAttachments(useChatStore.getState(), session.threadId),
    ).toEqual([]);
    expect(
      selectThreadPendingAttachments(useChatStore.getState(), 'other-thread'),
    ).toEqual([excerpt]);
    expect(onCommit).toHaveBeenCalledOnce();
  });

  it('localizes the unified source state in Chinese', async () => {
    await translations.changeLanguage('zh-CN');
    setNodes([node('note', { selected: true })]);
    useChatStore.getState().setSelectionAttachment(excerpt);
    render();
    expect(
      container.querySelector('[role="group"]')?.getAttribute('aria-label'),
    ).toBe('随消息发送');
    expect(container.textContent).toContain('1 个已选节点');
    expect(button('将此摘录固定到当前对话')).toBeDefined();
  });

  it('suppresses implicit Canvas selection in Studio while preserving explicit attachments and adjacent candidates', () => {
    usePanelStore.setState({ isStudio: true });
    setNodes([
      node('Implicit Selected', { selected: true }),
      node('Adjacent Note'),
      node('Pinned Note'),
    ]);
    useGesturePreviewStore.setState({
      sketchStrokeSelection: { ink: ['stroke-1'] },
    });
    useChatStore.getState().addPendingAttachment(session.threadId, {
      type: 'text',
      source: 'selection',
      originNodeId: 'Pinned Note',
      label: 'Pinned Note',
    });

    render({ adjacentNodeSourceId: 'Adjacent Note' });

    expect(container.textContent).not.toContain('selected node');
    expect(container.querySelector('[data-context-selection]')).toBeNull();
    expect(container.textContent).toContain('Pinned Note');
    expect(button('Add Adjacent Note')).toBeDefined();
  });

  it('reactively updates implicit selection sources on Studio transitions and ignores transient Studio sidebar multi-selection', () => {
    setNodes([node('Note A', { selected: true }), node('Note B')]);
    render();
    expect(container.textContent).toContain('1 selected node');

    act(() => {
      usePanelStore.setState({ isStudio: true });
      useSidebarSelectionStore
        .getState()
        .setSelection(session.canvasId, ['Note A', 'Note B'], 'Note B');
    });
    expect(container.querySelector('[data-context-selection]')).toBeNull();
    expect(container.textContent).not.toContain('selected node');

    act(() => {
      useSidebarSelectionStore.getState().clearSelection();
      usePanelStore.setState({ isStudio: false });
    });
    expect(container.textContent).toContain('1 selected node');
  });

  it.each(['note', 'pdf', 'missing-pdf'])(
    'attaches a cross-Space adjacent %s only after its content is available',
    async (kind) => {
      const isPdf = kind !== 'note';
      const readContent = vi
        .spyOn(canvasApi, 'getNodeContent')
        .mockResolvedValue(
          kind === 'missing-pdf'
            ? null
            : {
                nodeId: 'remote-adj',
                type: 'pdf',
                label: 'Cross Note',
                content: 'External body',
                rev: 'revision',
              },
        );
      const showToast = vi
        .spyOn(toastApi, 'toast')
        .mockReturnValue('error-toast');
      const onCommit = vi.fn();
      useWorkspaceStore.setState({
        workspaceId: 'ws-1',
        spaceTitles: { 'space-other': 'Research Space' },
      });
      useSpaceDocumentStore.setState({
        documents: {
          'space-other': {
            canvasId: 'space-other',
            title: 'Research Space',
            nodes: [
              node('remote-adj', {
                type: isPdf ? 'pdf' : 'note',
                data: isPdf
                  ? { label: 'Cross Note', src: 'paper.pdf' }
                  : { label: 'Cross Note', content: 'External body' },
              }),
            ],
            edges: [],
            version: 1,
            basis: null,
            contentPosition: null,
            access: null,
            isLoading: false,
            notFound: false,
          },
        },
      });

      render({
        adjacentNodeSourceId: 'remote-adj',
        adjacentNodeSourceCanvasId: 'space-other',
        onCommit,
      });

      const addBtn = button('Add Cross Note (Research Space)');
      expect(addBtn.textContent).toBe('Cross Note (Research Space)');
      await act(async () => addBtn.click());
      if (kind === 'missing-pdf') {
        expect(
          selectThreadPendingAttachments(
            useChatStore.getState(),
            session.threadId,
          ),
        ).toEqual([]);
        expect(onCommit).not.toHaveBeenCalled();
        expect(showToast).toHaveBeenCalledWith(
          'Failed to load PDF text for "Cross Note".',
          { tone: 'danger' },
        );
        expect(button('Add Cross Note (Research Space)')).toBeDefined();
        useSpaceDocumentStore.getState().resetAll();
        return;
      }
      expect(
        selectThreadPendingAttachments(
          useChatStore.getState(),
          session.threadId,
        ),
      ).toEqual([
        {
          type: isPdf ? 'pdf' : 'text',
          source: 'selection',
          originNodeId: 'remote-adj',
          originCanvasId: 'space-other',
          label: 'Cross Note (Research Space)',
          content: 'External body',
          ...(isPdf ? { url: expect.stringContaining('paper.pdf') } : {}),
        },
      ]);
      expect(onCommit).toHaveBeenCalledOnce();
      expect(showToast).not.toHaveBeenCalled();
      if (isPdf)
        expect(readContent).toHaveBeenCalledExactlyOnceWith(
          'space-other',
          'remote-adj',
        );
      else expect(readContent).not.toHaveBeenCalled();

      useSpaceDocumentStore.getState().resetAll();
    },
  );
});
