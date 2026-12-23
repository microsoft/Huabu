// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { NoteNode, type NoteNodeType } from './NoteNode';

import type { Node, NodeProps } from '@xyflow/react';
import type * as ReactI18next from 'react-i18next';

const mocks = vi.hoisted(() => ({
  nodes: [] as Node[],
  zoom: 1,
  mode: 'overview' as 'minimal' | 'overview' | 'reading',
  propose: vi.fn(),
  canWrite: true,
  update: vi.fn(),
  move: vi.fn(),
}));
vi.mock('@xyflow/react', () => ({
  useStoreApi: () => ({
    getState: () => ({ transform: [0, 0, mocks.zoom] }),
    subscribe: () => () => {},
  }),
  useStore: (select: (state: unknown) => unknown) =>
    select({
      transform: [0, 0, mocks.zoom],
      nodeLookup: new Map(),
      height: 800,
    }),
}));
vi.mock('@/store/canvasStore', () => {
  const getState = () => ({
    nodes: mocks.nodes,
    canvasId: 'c1',
    updateNodeData: mocks.update,
    moveNoteBlockIntoNote: mocks.move,
  });
  return {
    selectCanWriteCanvas: () => mocks.canWrite,
    default: Object.assign(
      (select: (state: unknown) => unknown) => select(getState()),
      { getState },
    ),
  };
});
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactI18next>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/hooks/useNodePresentation', () => ({
  useNodePresentation: () => ({ mode: mocks.mode, isVisible: true }),
}));
vi.mock('../shared/nodeHydrationScheduler', () => ({
  useDeferredHydration: () => true,
}));
vi.mock('../shared/height/commitQueue', () => ({
  proposeMeasuredHeight: mocks.propose,
  cancelMeasuredHeight: vi.fn(),
}));
vi.mock('./heightMemory', () => ({ useTrackNoteFixedHeight: vi.fn() }));
vi.mock('../NodeWrapper', () => ({
  NodeWrapper: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock('../MissingFileBanner', () => ({ MissingFileBanner: () => null }));
vi.mock('@/components/Common/FloatingToolbar', () => ({
  FloatingToolbar: { ActionButton: () => null },
}));
vi.mock('@/components/Common/Loading', () => ({ Loading: () => null }));
vi.mock('@/components/Milkdown/MilkdownPreview', () => ({
  MilkdownPreview: ({ markdown }: { markdown: string }) => <p>{markdown}</p>,
}));
vi.mock('@/store/previewWorkspace/actions', () => ({
  openPreviewNode: vi.fn(),
}));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
function required<T>(value: T | null | undefined): T {
  if (value === null || value === undefined)
    throw new Error('Missing Note test element or observer');
  return value;
}
let container: HTMLDivElement;
let root: Root;
const render = () =>
  act(() =>
    root.render(
      <NoteNode
        {...({
          id: 'n1',
          data: { ...mocks.nodes[0].data },
          selected: true,
        } as NodeProps<NoteNodeType>)}
      />,
    ),
  );

beforeEach(() => {
  mocks.canWrite = true;
  mocks.update.mockReset();
  mocks.move.mockReset();
  mocks.nodes = [
    {
      id: 'n1',
      type: 'note',
      selected: true,
      position: { x: 0, y: 0 },
      style: { width: 400, height: 300 },
      data: { content: 'Document', heightMode: 'auto' },
    },
  ];
  mocks.zoom = 1;
  mocks.mode = 'overview';
  mocks.propose.mockReset();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    'requestAnimationFrame',
    vi.fn(() => 1),
  );
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('mounted Note reader', () => {
  it.each(['auto', 'fixed'])(
    'keeps %s geometry across reflow and scroll',
    (heightMode) => {
      mocks.nodes[0].data.heightMode = heightMode;
      mocks.nodes[0].data.content = 'Original paragraph.\n\n'.repeat(1000);
      render();
      const viewport = required(
        container.querySelector<HTMLElement>(
          '[data-note-scroll-enabled="true"]',
        ),
      );
      const first = required(viewport.querySelector('p'));
      mocks.zoom = 0.35;
      mocks.mode = 'minimal';
      render();
      expect(viewport.querySelector('p')).toBe(first);
      expect(first.textContent).toBe(mocks.nodes[0].data.content);
      act(() => {
        viewport.scrollTop = 5000;
        viewport.dispatchEvent(new Event('scroll'));
      });
      expect(viewport.contains(first)).toBe(true);
      expect(mocks.propose).not.toHaveBeenCalled();
      expect(mocks.update).not.toHaveBeenCalled();
      expect(mocks.nodes[0].style).toEqual({ width: 400, height: 300 });
    },
  );
  it.each([false, true])(
    'inline note drops respect write permission (write: %s)',
    (write) => {
      mocks.canWrite = write;
      render();
      const target = required(
        container.querySelector('.relative.h-full.w-full.overflow-hidden'),
      );
      const event = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', {
        value: {
          types: ['application/x-huabu-dnd'],
          getData: () =>
            JSON.stringify({
              dragId: 'test-drop',
              kind: 'note',
              origin: { type: 'user-excerpt' },
              data: { content: 'Added' },
            }),
        },
      });
      act(() => target.dispatchEvent(event));
      if (write)
        expect(mocks.update).toHaveBeenCalledWith('n1', {
          content: 'Document\n\nAdded',
        });
      else expect(mocks.update).not.toHaveBeenCalled();
      expect(mocks.move).not.toHaveBeenCalled();
    },
  );
});
