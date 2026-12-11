// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act, useEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import useCanvasStore from '@/store/canvasStore';
import { useCommentDestinationMemory } from '@/store/commentDestinationMemory';
import {
  activateTab,
  createEmptyWorkspace,
  openTarget,
} from '@/store/previewWorkspace/model';
import { previewTargetKey } from '@/store/previewWorkspace/scrollMemory';
import { useSpaceDocumentStore } from '@/store/spaceDocumentStore';

import { PreviewGroup } from './PreviewGroup';

import type { ChatConnectionChangeHandler } from './PreviewRenderer';
import type { AcpConnectionInfo } from '../ChatPanel/AcpConnectionBadge';
import type { CanvasPreviewWorkspace } from '@/store/previewWorkspace/model';
import type { Node } from '@xyflow/react';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const trackers = vi.hoisted(() => ({
  effectEvents: [] as string[],
  rendererProps: new Map<
    string,
    {
      chatOpenRequest?: { nonce: number };
      hasFocusPriority: boolean;
      nodeFocusRequestNonce?: number;
      isActive?: boolean;
      activationId?: number;
    }
  >(),
  tabStripRenders: 0,
  stripConnection: null as AcpConnectionInfo | null,
  connectionHandlers: new Map<string, ChatConnectionChangeHandler>(),
  activate: (_tabId: string) => {},
}));

vi.mock('./PreviewTabStrip', () => ({
  panelElementId: (groupId: string) => `panel-${groupId}`,
  tabElementId: (groupId: string, tabId: string) => `tab-${groupId}-${tabId}`,
  PreviewTabStrip: ({
    activeChatConnection,
    onActivate,
  }: {
    activeChatConnection?: AcpConnectionInfo;
    onActivate: (tabId: string) => void;
  }) => {
    trackers.activate = onActivate;
    trackers.tabStripRenders += 1;
    trackers.stripConnection = activeChatConnection ?? null;
    return <div data-testid="tab-strip" />;
  },
}));

vi.mock('./PreviewRenderer', () => ({
  PreviewRenderer: ({
    tabId,
    chatOpenRequest,
    hasFocusPriority,
    nodeFocusRequestNonce,
    isActive,
    activationId,
    onChatConnectionChange,
  }: {
    tabId: string;
    chatOpenRequest?: { nonce: number };
    hasFocusPriority: boolean;
    nodeFocusRequestNonce?: number;
    isActive?: boolean;
    activationId?: number;
    onChatConnectionChange: ChatConnectionChangeHandler;
  }) => {
    const [count, setCount] = useState(0);
    trackers.connectionHandlers.set(tabId, onChatConnectionChange);
    trackers.rendererProps.set(tabId, {
      chatOpenRequest,
      hasFocusPriority,
      nodeFocusRequestNonce,
      isActive,
      activationId,
    });
    useEffect(() => {
      trackers.effectEvents.push(`setup:${tabId}`);
      return () => {
        trackers.effectEvents.push(`cleanup:${tabId}`);
      };
    }, [tabId]);
    return (
      <button
        type="button"
        data-testid={`renderer-${tabId}`}
        data-count={count}
        onClick={() => setCount((current) => current + 1)}
      />
    );
  },
}));

function node(id: string, x = 0): Node {
  return {
    id,
    type: 'note',
    position: { x, y: 0 },
    data: { label: id },
  };
}

function workspaceWithTwoTabs(): CanvasPreviewWorkspace {
  let workspace = createEmptyWorkspace('g1');
  workspace = openTarget(
    workspace,
    { kind: 'node', canvasId: 'canvas', nodeId: 'a' },
    {},
    { tabId: 'a' },
  ).workspace;
  workspace = openTarget(
    workspace,
    { kind: 'node', canvasId: 'canvas', nodeId: 'b' },
    {},
    { tabId: 'b' },
  ).workspace;
  return workspace;
}

let container: HTMLDivElement;
let root: Root;

function renderGroup(
  workspace: CanvasPreviewWorkspace,
  requests: {
    chatOpenRequest?: {
      tabId: string;
      position: 'last-user' | 'bottom';
      nonce: number;
    };
    nodeFocusRequest?: { tabId: string; nonce: number };
  } = {},
) {
  root.render(
    <PreviewGroup
      group={workspace.groups[0]}
      workspace={workspace}
      isFocused
      onFocus={vi.fn()}
      onActivate={vi.fn()}
      onClose={vi.fn()}
      onCloseTabs={vi.fn()}
      onPromote={vi.fn()}
      nodeFocusRequest={requests.nodeFocusRequest ?? null}
      onNodeFocusRequestHandled={vi.fn()}
      chatOpenRequest={requests.chatOpenRequest ?? null}
      onChatOpenRequestHandled={vi.fn()}
      onSplit={vi.fn()}
      onCloseEmptyGroup={vi.fn()}
      onNewChat={vi.fn()}
      tabDropIndicator={null}
      isFullscreen={false}
    />,
  );
}

beforeEach(() => {
  trackers.effectEvents.length = 0;
  trackers.rendererProps.clear();
  trackers.tabStripRenders = 0;
  trackers.stripConnection = null;
  trackers.connectionHandlers.clear();
  useCanvasStore.setState({
    canvasId: 'canvas',
    nodes: [node('a'), node('b')],
  });
  useSpaceDocumentStore.setState({ documents: {} });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useCanvasStore.setState({ canvasId: '', nodes: [] });
  useSpaceDocumentStore.setState({ documents: {} });
});

it('records actual tab activation and panel interaction, not restored layout or programmatic focus', async () => {
  useCanvasStore.setState({
    nodes: ['a', 'b'].map((id) => ({
      ...node(id),
      type: 'question',
      data: { threadId: `thread-${id}` },
    })),
  });
  const workspace = workspaceWithTwoTabs();
  await act(async () => renderGroup(workspace));
  const memory = () => useCommentDestinationMemory.getState().lastPreview;
  expect(memory()).toBeNull();
  const panel = container.querySelector('[role="tabpanel"]');
  if (!panel) throw new Error('Missing preview panel');
  act(() => panel.dispatchEvent(new FocusEvent('focusin', { bubbles: true })));
  expect(memory()).toBeNull();
  act(() => trackers.activate('a'));
  expect(memory()?.nodeId).toBe('a');
  act(() =>
    panel.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })),
  );
  expect(memory()?.nodeId).toBe('b');
  act(() => trackers.activate('a'));
  act(() =>
    panel.dispatchEvent(
      new KeyboardEvent('keyup', { key: 'Tab', bubbles: true }),
    ),
  );
  expect(memory()?.nodeId).toBe('b');
});

describe('PreviewGroup retention', () => {
  it('scopes reported status to the active semantic target and ignores old cleanup', async () => {
    let workspace = workspaceWithTwoTabs();
    await act(async () => renderGroup(workspace));
    const report = trackers.connectionHandlers.get('b');
    expect(report).toBeDefined();
    const aKey = previewTargetKey(workspace.tabs.a.target);
    const bKey = previewTargetKey(workspace.tabs.b.target);
    const connection: AcpConnectionInfo = {
      status: 'connected',
      alias: 'Agent B',
    };
    act(() => report?.('b', bKey, connection));
    expect(trackers.stripConnection).toEqual(connection);
    workspace = activateTab(workspace, 'a');
    await act(async () => renderGroup(workspace));
    expect(trackers.stripConnection).toBeNull();
    act(() => report?.('a', aKey, { ...connection, alias: 'Agent A' }));
    act(() => report?.('b', bKey, null));
    expect(trackers.stripConnection?.alias).toBe('Agent A');
    workspace = {
      ...workspace,
      tabs: {
        ...workspace.tabs,
        a: {
          ...workspace.tabs.a,
          target: { kind: 'chat', canvasId: 'canvas', threadId: 'replacement' },
        },
      },
    };
    await act(async () => renderGroup(workspace));
    expect(trackers.stripConnection).toBeNull();
    act(() =>
      report?.('a', previewTargetKey(workspace.tabs.a.target), {
        ...connection,
        alias: 'Replacement',
      }),
    );
    act(() => report?.('a', aKey, null));
    expect(trackers.stripConnection?.alias).toBe('Replacement');
  });

  it('does not rerender the group when only node positions change', async () => {
    const workspace = workspaceWithTwoTabs();
    await act(async () => renderGroup(workspace));
    const rendersBeforeMove = trackers.tabStripRenders;

    await act(async () => {
      useCanvasStore.setState({ nodes: [node('a', 100), node('b')] });
    });

    expect(trackers.tabStripRenders).toBe(rendersBeforeMove);
  });

  it('ignores pooled content edits but updates retention when a referenced node changes type', async () => {
    useCanvasStore.setState({ canvasId: 'primary', nodes: [] });
    const document = {
      canvasId: 'canvas',
      title: 'Pooled Space',
      nodes: [node('a'), node('b')],
      edges: [],
      version: 1,
      basis: null,
      contentPosition: null,
      access: { write: true, manage: true },
      isLoading: false,
      notFound: false,
    };
    useSpaceDocumentStore.setState({
      documents: {
        canvas: document,
        other: { ...document, canvasId: 'other' },
      },
    });
    await act(async () => renderGroup(workspaceWithTwoTabs()));
    const renders = trackers.tabStripRenders;
    expect(
      container.querySelector('[data-testid="renderer-a"]'),
    ).not.toBeNull();

    for (const canvasId of ['other', 'canvas']) {
      await act(async () =>
        useSpaceDocumentStore.setState((state) => ({
          documents: {
            ...state.documents,
            [canvasId]: {
              ...state.documents[canvasId],
              nodes: document.nodes.map((item) => ({
                ...item,
                data: { ...item.data, content: 'Edited content' },
              })),
            },
          },
        })),
      );
      expect(trackers.tabStripRenders).toBe(renders);
    }

    await act(async () =>
      useSpaceDocumentStore.setState((state) => ({
        documents: {
          ...state.documents,
          canvas: {
            ...document,
            nodes: [{ ...node('a'), type: 'image' }, node('b')],
          },
        },
      })),
    );
    expect(container.querySelector('[data-testid="renderer-a"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="renderer-b"]'),
    ).not.toBeNull();
  });

  it('retains state while hidden and restarts effects when shown', async () => {
    let workspace = workspaceWithTwoTabs();
    await act(async () => renderGroup(workspace));

    const activeRenderer = container.querySelector<HTMLButtonElement>(
      '[data-testid="renderer-b"]',
    );
    expect(activeRenderer).not.toBeNull();
    act(() => activeRenderer?.click());
    expect(activeRenderer?.dataset.count).toBe('1');

    workspace = activateTab(workspace, 'a');
    await act(async () => renderGroup(workspace));
    expect(trackers.effectEvents).toContain('cleanup:b');

    workspace = activateTab(workspace, 'b');
    await act(async () => renderGroup(workspace));
    expect(
      container.querySelector<HTMLElement>('[data-testid="renderer-b"]')
        ?.dataset.count,
    ).toBe('1');
    expect(
      trackers.effectEvents.filter((event) => event === 'setup:b'),
    ).toHaveLength(2);
  });

  it('does not deliver focus or opening requests to a hidden renderer', async () => {
    const workspace = workspaceWithTwoTabs();
    await act(async () =>
      renderGroup(workspace, {
        nodeFocusRequest: { tabId: 'a', nonce: 1 },
        chatOpenRequest: { tabId: 'a', position: 'bottom', nonce: 2 },
      }),
    );

    expect(trackers.rendererProps.get('a')).toEqual({
      chatOpenRequest: undefined,
      hasFocusPriority: false,
      nodeFocusRequestNonce: undefined,
      isActive: false,
      activationId: undefined,
    });
    expect(trackers.rendererProps.get('b')?.hasFocusPriority).toBe(true);
  });

  it('changes activation identity only after a real tab switch', async () => {
    let workspace = workspaceWithTwoTabs();
    await act(async () => renderGroup(workspace));
    const original = trackers.rendererProps.get('b')?.activationId;
    workspace = activateTab(workspace, 'b');
    await act(async () => renderGroup(workspace));
    expect(trackers.rendererProps.get('b')?.activationId).toBe(original);
    workspace = activateTab(workspace, 'a');
    await act(async () => renderGroup(workspace));
    workspace = activateTab(workspace, 'b');
    await act(async () => renderGroup(workspace));
    expect(trackers.rendererProps.get('b')?.activationId).not.toBe(original);
  });

  it('retains inactive file and fileReference tabs in the single warm slot while unmounting URL tabs', async () => {
    useCanvasStore.setState({
      nodes: [
        {
          ...node('fileRef'),
          type: 'fileReference',
          data: {
            fileReference: { agentletId: 'dev-1', path: '/notes.md' },
          },
        },
      ],
    });
    let workspace = createEmptyWorkspace('g1');
    workspace = openTarget(
      workspace,
      {
        kind: 'file',
        canvasId: 'canvas',
        agentletId: 'dev-1',
        path: '/explorer.ts',
      },
      {},
      { tabId: 'fileTab' },
    ).workspace;
    workspace = openTarget(
      workspace,
      { kind: 'node', canvasId: 'canvas', nodeId: 'fileRef' },
      {},
      { tabId: 'refTab' },
    ).workspace;

    await act(async () => renderGroup(workspace));
    expect(
      container.querySelector('[data-testid="renderer-fileTab"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="renderer-refTab"]'),
    ).not.toBeNull();

    workspace = openTarget(
      workspace,
      { kind: 'url', canvasId: 'canvas', url: 'https://example.com' },
      {},
      { tabId: 'urlTab' },
    ).workspace;
    await act(async () => renderGroup(workspace));
    // Active URL tab + warm refTab stay mounted; older fileTab unmounts beyond the 1-warm-tab cap.
    expect(
      container.querySelector('[data-testid="renderer-urlTab"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="renderer-refTab"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="renderer-fileTab"]'),
    ).toBeNull();

    // Switching back to fileTab unmounts urlTab (not eligible for warm retention) while keeping refTab warm.
    workspace = activateTab(workspace, 'fileTab');
    await act(async () => renderGroup(workspace));
    expect(
      container.querySelector('[data-testid="renderer-fileTab"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="renderer-refTab"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="renderer-urlTab"]'),
    ).toBeNull();
  });
});
