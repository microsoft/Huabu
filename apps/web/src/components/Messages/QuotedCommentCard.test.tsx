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

it('shows only the selected content and the comment, and opens the source from the content line', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  await i18n.changeLanguage('en');
  useCanvasStore.setState({
    canvasId: 'local',
    nodes: [
      {
        id: 'node-source',
        type: 'note',
        position: { x: 0, y: 0 },
        data: { type: 'note', label: 'Landing plan', content: '' },
      },
    ] as never,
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
              quote: 'Second screen',
              contextBefore: '',
              contextAfter: '',
              comment: 'Where does the demo come from?',
              source: {
                kind: 'note',
                canvasId: 'local',
                nodeId: 'node-source',
                snapshotRevision: 'rev',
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
    // The node's name is not part of the card; it is in the tooltip only.
    expect(host.textContent).toBe(
      'Second screenWhere does the demo come from?',
    );
    const line = host.querySelector<HTMLButtonElement>('blockquote button');
    expect(line?.textContent).toBe('Second screen');
    expect(line?.className).toContain('cursor-pointer');
    // Not styled as a link: no underline and no link color on hover.
    expect(line?.className).not.toContain('underline');
    expect(line?.className).not.toContain('text-info');
    // A rounded rectangle of its own, with no rule beside the text.
    const card = host.querySelector('[data-quoted-comment]');
    expect(card?.classList.contains('rounded-xl')).toBe(true);
    expect(card?.classList.contains('bg-bg-default')).toBe(true);
    expect(card?.querySelector('.w-0\\.5')).toBeNull();
    // The node's name is in the tooltip and takes the tooltip's own text colour
    // like every other tooltip, not a colour of its own.
    await act(async () => line?.focus());
    const tooltip = document.body.querySelector('[role="tooltip"]');
    const origin = [...(tooltip?.querySelectorAll('span') ?? [])].find(
      (span) => span.textContent === 'Landing plan',
    );
    expect(origin).toBeDefined();
    expect(origin?.className).not.toMatch(/text-fg|opacity|text-info/);
  } finally {
    act(() => root.unmount());
    router.dispose();
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('shows the cropped region for an Image comment and keeps its title as the name', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  await i18n.changeLanguage('en');
  useCanvasStore.setState({ canvasId: 'local', nodes: [] });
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
              quote: 'Wireframe',
              contextBefore: '',
              contextAfter: '',
              comment: 'Too tight',
              source: {
                kind: 'image',
                canvasId: 'local',
                nodeId: 'node-image',
                src: 'artifact-wire.png',
                region: { x: 0.1, y: 0.5, width: 0.8, height: 0.4 },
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
    const region = host.querySelector<HTMLElement>('[data-quoted-region]');
    expect(region?.style.height).toBe('32px');
    // The title stays in the control for assistive technology and search.
    expect(host.querySelector('blockquote button .sr-only')?.textContent).toBe(
      'Wireframe',
    );
  } finally {
    act(() => root.unmount());
    router.dispose();
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('reopens a node-free file-reference PDF source via openPreviewFile from its content line', async () => {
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
      '[data-quoted-comment] blockquote button',
    );
    if (!button) throw new Error('Missing source control');
    // The card shows the content and the comment; the file and its pages
    // are in the tooltip, not on the card.
    expect(button.textContent).toBe('Attention(Q, K, V)');
    expect(host.textContent).not.toContain('/papers/attention.pdf');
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

it('shows the images a quotation carries as images, not as their Markdown', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  await i18n.changeLanguage('en');
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <QuotedCommentCard
          comment={{
            quote:
              'See ![](artifact-910692e1-810c-4bdf-ac77-53b2f6893cb1.png) here',
            contextBefore: '',
            contextAfter: '',
            comment: 'Which one?',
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
    const line = host.querySelector('blockquote button');
    expect(line?.querySelectorAll('img[data-quoted-image]')).toHaveLength(1);
    expect(line?.textContent).toBe('See  here');
    expect(line?.getAttribute('aria-label')).toBe('Quoted passage');
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
