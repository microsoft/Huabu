// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import useCanvasStore from '@/store/canvasStore';
import { createEmptyWorkspace } from '@/store/previewWorkspace/model';
import { usePreviewWorkspaceStore } from '@/store/previewWorkspace/store';

import { QuotedCommentCard } from './QuotedCommentCard';

import type { QuotedComment } from '@huabu/shared';

const sources: NonNullable<QuotedComment['source']>[] = [
  {
    kind: 'note',
    canvasId: 'remote',
    nodeId: 'node-source',
    snapshotRevision: 'rev',
  },
  { kind: 'pdf', canvasId: 'remote', nodeId: 'node-source', pages: [1] },
  {
    kind: 'file-reference',
    canvasId: 'remote',
    nodeId: 'node-source',
    agentletId: 'device',
    path: '/file.txt',
    contentVersion: 'a'.repeat(64),
    offsetUnit: 'utf-16',
    from: 0,
    to: 1,
    loadedLength: 1,
    complete: true,
  },
  {
    kind: 'file-reference',
    canvasId: 'remote',
    nodeId: 'node-source',
    agentletId: 'device',
    path: '/papers/spec.pdf',
    contentVersion: 'a'.repeat(64),
    pages: [2, 3],
  },
];

it('renders Chat quotations without a redundant source label or navigation control', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  await i18n.changeLanguage('en');
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <QuotedCommentCard
          comment={{
            quote: 'Selected passage',
            contextBefore: '',
            contextAfter: '',
            comment: 'Explain this',
            source: {
              kind: 'chat',
              canvasId: 'space',
              threadId: 'thread',
              messageId: 'message',
            },
          }}
        />,
      ),
    );
    expect(host.textContent).toBe('Selected passageExplain this');
    expect(host.querySelectorAll('button')).toHaveLength(1);
    expect(host.querySelector('blockquote button')?.textContent).toBe(
      'Selected passage',
    );
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it.each(
  sources.flatMap((source) => [source, { ...source, canvasId: 'local' }]),
)('opens a $canvasId $kind source in its owning Space', async (source) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  await i18n.changeLanguage('en');
  useCanvasStore.setState({ canvasId: 'local', nodes: [] });
  usePreviewWorkspaceStore.setState({
    canvasId: 'local',
    workspace: createEmptyWorkspace('group'),
  });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const router = createMemoryRouter(
    [
      {
        path: '*',
        element: (
          <QuotedCommentCard
            comment={{
              quote: 'text',
              contextBefore: '',
              contextAfter: '',
              comment: 'explain',
              source,
            }}
          />
        ),
      },
    ],
    { initialEntries: ['/canvas/local'] },
  );
  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    const button = host.querySelector<HTMLButtonElement>(
      '[data-quoted-comment] button',
    );
    if (!button) throw new Error('Missing source control');
    await act(async () => button.click());
    if (source.canvasId === 'local') {
      expect(router.state.location.pathname).toBe('/canvas/local');
      expect(router.state.location.search).toBe('');
      expect(
        Object.values(usePreviewWorkspaceStore.getState().workspace.tabs).map(
          (tab) => tab.target,
        ),
      ).toEqual([{ kind: 'node', canvasId: 'local', nodeId: 'node-source' }]);
    } else {
      expect(router.state.location.pathname).toBe('/canvas/remote');
      expect(router.state.location.search).toBe('?node=node-source');
      expect(router.state.location.state).toMatchObject({
        returnToSpace: 'local',
      });
      expect(
        Object.keys(usePreviewWorkspaceStore.getState().workspace.tabs),
      ).toHaveLength(0);
    }
  } finally {
    act(() => root.unmount());
    router.dispose();
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('displays PDF page badge and reopens a node-free file-reference PDF source via openPreviewFile', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  await i18n.changeLanguage('en');
  useCanvasStore.setState({ canvasId: 'local', nodes: [] });
  usePreviewWorkspaceStore.setState({
    canvasId: 'local',
    workspace: createEmptyWorkspace('group'),
  });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const router = createMemoryRouter(
    [
      {
        path: '*',
        element: (
          <QuotedCommentCard
            comment={{
              quote: 'Attention(Q, K, V)',
              contextBefore: '',
              contextAfter: '',
              comment: 'Explain scaling factor',
              source: {
                kind: 'file-reference',
                canvasId: 'local',
                agentletId: 'dev-linux',
                path: '/papers/attention.pdf',
                contentVersion: 'c'.repeat(64),
                pages: [4, 5],
              },
            }}
          />
        ),
      },
    ],
    { initialEntries: ['/canvas/local'] },
  );
  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    const button = host.querySelector<HTMLButtonElement>(
      '[data-quoted-comment] button',
    );
    if (!button) throw new Error('Missing source control');
    expect(button.textContent).toContain('/papers/attention.pdf · PDF 4, 5');
    await act(async () => button.click());
    expect(
      Object.values(usePreviewWorkspaceStore.getState().workspace.tabs).map(
        (tab) => tab.target,
      ),
    ).toEqual([
      {
        kind: 'file',
        canvasId: 'local',
        agentletId: 'dev-linux',
        path: '/papers/attention.pdf',
      },
    ]);
  } finally {
    act(() => root.unmount());
    router.dispose();
    host.remove();
    vi.unstubAllGlobals();
  }
});
