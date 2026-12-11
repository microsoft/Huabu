// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '@/api/_client';
import { dismissToast, toast, ToastContainer } from '@/components/Common/Toast';
import { DataDraftResolutionModal } from '@/components/Nodes/data/DataDraftResolutionModal';
import { MoveConfirmationModal } from '@/components/Space/MoveConfirmationModal';
import {
  dismissMoveSuccessToasts,
  moveNodesToSpace,
} from '@/components/Space/moveNodesToSpace';
import en from '@/i18n/resources/en/common.json';
import zhCN from '@/i18n/resources/zh-CN/common.json';
import useCanvasStore from '@/store/canvasStore';
import { useCanvasSyncStore } from '@/store/canvasSyncStore';
import {
  dataPreviewDraftKey,
  useDataPreviewDraftStore,
} from '@/store/dataPreviewDraftStore';
import { usePanelStore } from '@/store/panelStore';
import { createEmptyWorkspace } from '@/store/previewWorkspace/model';
import { usePreviewWorkspaceStore } from '@/store/previewWorkspace/store';
import { useRemoteConversationOwnerStore } from '@/store/remoteConversationOwner';
import {
  drainSpacePendingSaves,
  ensureSpaceLoaded,
  useSpaceDocumentStore,
} from '@/store/spaceDocumentStore';
import { useWorkspaceStore } from '@/store/workspaceStore';
import { pageLifecycle } from '@/utils/pageLifecycle';

import { MoveSelectionPopover } from './MoveSelectionPopover';

import type * as ToastModule from '@/components/Common/Toast';
import type * as I18nModule from '@/i18n';
import type * as SpaceDocumentModule from '@/store/spaceDocumentStore';
import type { MoveSelectionErrorCode } from '@huabu/shared';
import type { Node } from '@xyflow/react';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const {
  adoptRemoteNodeContent,
  drainPendingSaves,
  requestCanvasResync,
  listCanvases,
  moveCanvasSelection,
  putNodeContent,
  translate,
  navigate,
} = vi.hoisted(() => ({
  adoptRemoteNodeContent: vi.fn().mockResolvedValue(undefined),
  drainPendingSaves: vi.fn().mockResolvedValue(undefined),
  requestCanvasResync: vi.fn(),
  listCanvases: vi.fn(),
  moveCanvasSelection: vi.fn(),
  putNodeContent: vi.fn(),
  translate: vi.fn((key: string, options?: Record<string, unknown>) =>
    options?.nodes ? `${key}:${String(options.nodes)}` : key,
  ),
  navigate: vi.fn(),
}));

const moveResult = {
  movedNodeCount: 1,
  movedConversationCount: 0,
  destination: { canvasId: 'destination', title: 'Server destination title' },
  roots: [
    {
      sourceNodeId: 'node-selected',
      destinationNodeId: 'moved-node',
      label: 'Selected',
    },
  ],
};

vi.mock('@/i18n', async (importOriginal) => {
  const original = await importOriginal<typeof I18nModule>();
  return { ...original, i18n: { ...original.i18n, t: translate } };
});

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal()),
  useTranslation: () => ({ t: translate }),
}));

vi.mock('react-router-dom', () => ({
  useNavigate: () => navigate,
}));

vi.mock('@/api/canvas', async (importOriginal) => ({
  ...(await importOriginal()),
  listCanvases,
  moveCanvasSelection,
  putNodeContent,
}));

vi.mock('@/store/canvasStore', async (importOriginal) => ({
  ...(await importOriginal()),
  adoptRemoteNodeContent,
  drainPendingSaves,
  requestCanvasResync,
}));

vi.mock('@/components/Common/Toast', async (importOriginal) => {
  const original = await importOriginal<typeof ToastModule>();
  return { ...original, toast: vi.fn(original.toast) };
});

vi.mock('@/store/spaceDocumentStore', async (importOriginal) => ({
  ...(await importOriginal<typeof SpaceDocumentModule>()),
  drainSpacePendingSaves: vi.fn().mockResolvedValue(undefined),
  ensureSpaceLoaded: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/store/canvasSyncSubscription', () => ({
  subscribeCanvasSync: () => () => {},
}));

const sensitiveMessage =
  'Synthetic Space secret; thread-synthetic; /synthetic/private/content; prompt-synthetic; credential-synthetic';
const sensitiveDetails = 'synthetic-private-details';
const knownErrors = {
  MOVE_SOURCE_STALE: 'sourceStale',
  MOVE_SOURCE_NODE_MISSING: 'sourceNodeMissing',
  MOVE_NODE_NOT_MOVABLE: 'nodeNotMovable',
  MOVE_DESTINATION_MISSING: 'destinationMissing',
  MOVE_DESTINATION_SAME_AS_SOURCE: 'sameDestination',
  MOVE_HIERARCHY_CYCLE: 'hierarchyCycle',
  MOVE_DESTINATION_CREATE_FAILED: 'destinationCreateFailed',
  MOVE_DESTINATION_CLEANUP_FAILED: 'reconcile',
  MOVE_AGENT_RUNNING: 'agentRunning',
  MOVE_AGENT_TASK_OWNED: 'agentTaskOwned',
  MOVE_AGENT_PENDING_CHANGES: 'agentPendingChanges',
  MOVE_AGENT_HISTORY_INVALID: 'agentHistoryInvalid',
  MOVE_AGENT_CLOSE_FAILED: 'agentCloseFailed',
  MOVE_AGENT_REHOME_FAILED: 'agentRehomeFailed',
  MOVE_ARTIFACT_MISSING: 'artifactMissing',
  MOVE_DESTINATION_CONFLICT: 'destinationConflict',
  MOVE_COMPENSATION_FAILED: 'reconcile',
  MOVE_OUTCOME_UNKNOWN: 'reconcile',
  MOVE_FAILED: null,
} as const satisfies Record<
  MoveSelectionErrorCode,
  keyof typeof en.moveSelection.errors | null
>;

let root: Root | undefined;
let container: HTMLDivElement | undefined;

beforeEach(() => {
  useSpaceDocumentStore.getState().resetAll();
  vi.mocked(drainSpacePendingSaves).mockReset().mockResolvedValue(undefined);
  vi.mocked(ensureSpaceLoaded).mockReset().mockResolvedValue(undefined);
  useCanvasStore.setState({
    moveSelectionSourceCanvasId: null,
    moveSelectionTargetIds: null,
  });
  usePanelStore.setState({ isStudio: false });
  useWorkspaceStore.setState({
    workspaceId: 'workspace-source',
    isReady: true,
    isSyncing: false,
    spaceTitles: {},
    spaceSummaries: {},
    spaceTitlesStatus: 'ready',
    spaceTitlesError: null,
  });
});

afterEach(() => {
  act(() => root?.unmount());
  dismissMoveSuccessToasts();
  for (const result of vi.mocked(toast).mock.results) {
    if (result.type === 'return') dismissToast(result.value);
  }
  vi.mocked(toast).mockClear();
  translate.mockClear();
  navigate.mockClear();
  container?.remove();
  root = undefined;
  container = undefined;
  useCanvasStore.setState({
    canvasId: '',
    nodes: [],
    moveSelectionDialogOpen: false,
    moveSelectionAnchor: null,
  });
  usePreviewWorkspaceStore.setState({
    canvasId: '',
    workspace: createEmptyWorkspace(),
    readIntentByTab: {},
    nodeFocusRequest: null,
    nodeFocusRequestSeq: 0,
    chatOpenRequest: null,
    chatOpenRequestSeq: 0,
  });
  usePanelStore.setState({
    isRightCollapsed: true,
    isPreviewFullscreen: false,
  });
  useRemoteConversationOwnerStore.setState({ entries: {} });
  useDataPreviewDraftStore.getState().reset();
  localStorage.clear();
  listCanvases.mockReset();
  moveCanvasSelection.mockReset();
  putNodeContent.mockReset();
  adoptRemoteNodeContent.mockReset().mockResolvedValue(undefined);
  drainPendingSaves.mockReset().mockResolvedValue(undefined);
  requestCanvasResync.mockReset();
  useCanvasSyncStore.setState({ canvasId: null });
});

async function submitFailure(error: unknown, duringSave = false) {
  listCanvases.mockResolvedValue({
    canvases: [{ canvasId: 'destination', title: 'Destination' }],
  });
  if (duringSave) drainPendingSaves.mockRejectedValueOnce(error);
  else moveCanvasSelection.mockRejectedValueOnce(error);
  useCanvasStore.setState({
    canvasId: 'source',
    version: 3,
    nodes: [
      {
        id: 'node-selected',
        type: 'note',
        position: { x: 0, y: 0 },
        data: { label: 'Selected' },
        selected: true,
      },
    ],
    moveSelectionDialogOpen: true,
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () =>
    root?.render(
      <>
        <MoveSelectionPopover />
        <ToastContainer />
      </>,
    ),
  );
  const move = Array.from(document.querySelectorAll('button')).find(
    (button) => button.textContent === 'Destination',
  );
  expect(move).toBeDefined();
  await act(async () => move?.click());
  expect(drainPendingSaves).toHaveBeenCalledTimes(1);
  expect(moveCanvasSelection).toHaveBeenCalledTimes(duringSave ? 0 : 1);
}

function expectSafeFailure(key: string, rawCode?: string) {
  expect(toast).toHaveBeenCalledExactlyOnceWith(key, {
    tone: 'danger',
    duration: 0,
  });
  expect(translate).toHaveBeenCalledWith(key);
  expect(document.body.textContent).toContain(key);
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  expect(useCanvasStore.getState().moveSelectionDialogOpen).toBe(true);
  for (const raw of [sensitiveMessage, sensitiveDetails, rawCode].filter(
    Boolean,
  )) {
    expect(document.body.textContent).not.toContain(raw);
    expect(JSON.stringify(vi.mocked(toast).mock.calls)).not.toContain(raw);
    expect(JSON.stringify(translate.mock.calls)).not.toContain(raw);
  }
}

describe('MoveSelectionPopover', () => {
  function setPooledSource() {
    useSpaceDocumentStore.setState({
      documents: {
        'pooled-source': {
          canvasId: 'pooled-source',
          title: 'Pooled source',
          nodes: [
            {
              id: 'node-selected',
              type: 'note',
              position: { x: 0, y: 0 },
              data: { label: 'Selected' },
            },
          ],
          edges: [],
          version: 9,
          basis: null,
          contentPosition: null,
          access: { write: true, manage: true },
          isLoading: false,
          notFound: false,
        },
      },
    });
  }

  it.each(['', 'other-canvas'])(
    'moves an explicit pooled selection without changing the route Canvas (%s)',
    async (routeCanvasId) => {
      usePanelStore.setState({ isStudio: true });
      useCanvasStore.setState({
        canvasId: routeCanvasId,
        nodes: [],
        edges: [],
      });
      setPooledSource();
      listCanvases.mockResolvedValue({
        canvases: [
          { canvasId: 'pooled-source', title: 'Source' },
          { canvasId: 'destination', title: 'Destination' },
        ],
      });
      moveCanvasSelection.mockResolvedValue(moveResult);
      useCanvasStore
        .getState()
        .setMoveSelectionDialogOpen(
          true,
          null,
          ['node-selected'],
          'pooled-source',
        );
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      await act(async () => root?.render(<MoveSelectionPopover />));
      const destination = Array.from(document.querySelectorAll('button')).find(
        (button) => button.textContent === 'Destination',
      );
      expect(destination).toBeDefined();
      await act(async () => destination?.click());
      expect(drainSpacePendingSaves).toHaveBeenCalledWith('pooled-source');
      expect(moveCanvasSelection).toHaveBeenCalledExactlyOnceWith(
        'pooled-source',
        expect.objectContaining({
          selectedNodeIds: ['node-selected'],
          expectedSourceVersion: 9,
          expectedMovedNodeIds: ['node-selected'],
        }),
      );
      expect(ensureSpaceLoaded).toHaveBeenCalledWith('pooled-source', {
        force: true,
        throwOnError: true,
      });
      expect(useCanvasStore.getState().canvasId).toBe(routeCanvasId);
      expect(useCanvasStore.getState().moveSelectionDialogOpen).toBe(false);
    },
  );

  it('keeps pooled child collection confirmation open and retries against the source Space', async () => {
    usePanelStore.setState({ isStudio: true });
    useCanvasStore.setState({ canvasId: '' });
    setPooledSource();
    moveCanvasSelection
      .mockRejectedValueOnce(
        new ApiError(
          409,
          {
            code: 'MOVE_AGENT_PENDING_CHANGES',
            message: 'Pending changes',
            details: {
              kind: 'resolution_required',
              pendingChanges: {
                changeCount: 1,
                affectedNodes: [{ nodeId: 'node-selected', label: 'Selected' }],
              },
            },
          },
          'Pending changes',
        ),
      )
      .mockResolvedValueOnce(moveResult);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root?.render(<MoveConfirmationModal />));
    let pending: Promise<boolean> | undefined;
    await act(async () => {
      pending = moveNodesToSpace(
        'pooled-source',
        ['node-selected'],
        { kind: 'new', title: 'Child', asChild: true },
        navigate,
      );
    });
    const confirm = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent === 'moveSelection.confirmDialog.confirm',
    );
    expect(confirm).toBeDefined();
    await act(async () => confirm?.click());
    expect(await pending).toBe(true);
    expect(moveCanvasSelection).toHaveBeenNthCalledWith(
      2,
      'pooled-source',
      expect.objectContaining({
        createSourcePreview: true,
        acceptPendingChanges: true,
        expectedSourceVersion: 9,
      }),
    );
    expect(useCanvasStore.getState().canvasId).toBe('');
  });

  it('does not move pooled nodes when saving their Space fails', async () => {
    usePanelStore.setState({ isStudio: true });
    useCanvasStore.setState({ canvasId: '' });
    setPooledSource();
    vi.mocked(drainSpacePendingSaves).mockRejectedValueOnce(
      new Error('Save failed'),
    );
    expect(
      await moveNodesToSpace(
        'pooled-source',
        ['node-selected'],
        { kind: 'new', title: 'Child', asChild: true },
        navigate,
      ),
    ).toBe(false);
    expect(moveCanvasSelection).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith('moveSelection.failed', {
      tone: 'danger',
      duration: 0,
    });
  });

  it('rechecks pooled permissions after saving and rejects the move', async () => {
    usePanelStore.setState({ isStudio: true });
    useCanvasStore.setState({ canvasId: '' });
    setPooledSource();
    vi.mocked(drainSpacePendingSaves).mockImplementationOnce(async () => {
      const doc = useSpaceDocumentStore.getState().documents['pooled-source'];
      if (!doc) throw new Error('Missing pooled source');
      useSpaceDocumentStore.setState({
        documents: {
          'pooled-source': { ...doc, access: { write: false, manage: false } },
        },
      });
    });
    expect(
      await moveNodesToSpace(
        'pooled-source',
        ['node-selected'],
        { kind: 'existing', canvasId: 'destination' },
        navigate,
      ),
    ).toBe(false);
    expect(moveCanvasSelection).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith('moveSelection.errors.sourceStale', {
      tone: 'danger',
      duration: 0,
    });
  });

  it('dismisses source-page success feedback without dismissing errors or allowing stale actions', async () => {
    useCanvasStore.setState({ canvasId: 'source', version: 3 });
    listCanvases.mockResolvedValue({ canvases: [] });
    moveCanvasSelection.mockResolvedValue(moveResult);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(<ToastContainer />);
      await moveNodesToSpace(
        'source',
        ['node-selected'],
        { kind: 'existing', canvasId: 'destination' },
        navigate,
      );
      toast('Keep this error', { tone: 'danger', duration: 0 });
    });
    const action = vi
      .mocked(toast)
      .mock.calls.find(([, opts]) => opts?.tone === 'success')?.[1]?.action;
    expect(action).toBeDefined();
    expect(document.body.textContent).toContain(
      'moveSelection.openDestination',
    );
    act(() => dismissMoveSuccessToasts());
    expect(useCanvasStore.getState().canvasId).toBe('source');
    expect(document.body.textContent).not.toContain(
      'moveSelection.openDestination',
    );
    expect(document.body.textContent).toContain('Keep this error');
    act(() => action?.onClick());
    expect(navigate).not.toHaveBeenCalled();
  });

  it('does not show late success feedback after leaving the source even when its store ID remains', async () => {
    useCanvasStore.setState({ canvasId: 'source', version: 3 });
    listCanvases.mockResolvedValue({ canvases: [] });
    let finish!: (value: typeof moveResult) => void;
    moveCanvasSelection.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const pending = moveNodesToSpace(
      'source',
      ['node-selected'],
      { kind: 'existing', canvasId: 'destination' },
      navigate,
    );
    await vi.waitFor(() => expect(moveCanvasSelection).toHaveBeenCalledOnce());
    dismissMoveSuccessToasts();
    finish(moveResult);
    expect(await pending).toBe(true);
    expect(useCanvasStore.getState().canvasId).toBe('source');
    expect(toast).not.toHaveBeenCalled();
    expect(useWorkspaceStore.getState().spaceTitles.destination).toBe(
      'Server destination title',
    );
  });

  it('uses the same migration path for child collection and ignores duplicate requests', async () => {
    useCanvasStore.setState({ canvasId: 'source', version: 3 });
    listCanvases.mockResolvedValue({ canvases: [] });
    let finish: ((value: typeof moveResult) => void) | undefined;
    moveCanvasSelection.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const first = moveNodesToSpace(
      'source',
      ['node-selected'],
      {
        kind: 'new',
        title: 'Untitled',
        asChild: true,
      },
      navigate,
    );
    expect(
      await moveNodesToSpace(
        'source',
        ['node-selected'],
        {
          kind: 'new',
          title: 'Untitled',
          asChild: true,
        },
        navigate,
      ),
    ).toBe(false);
    expect(moveCanvasSelection).toHaveBeenCalledExactlyOnceWith('source', {
      selectedNodeIds: ['node-selected'],
      destination: { kind: 'new', title: 'Untitled', asChild: true },
      createSourcePreview: true,
      expectedSourceVersion: 3,
      expectedMovedNodeIds: ['node-selected'],
    });
    finish?.(moveResult);
    expect(await first).toBe(true);
    expect(navigate).not.toHaveBeenCalled();
    expect(vi.mocked(toast).mock.calls.at(-1)?.[1]?.action?.label).toBe(
      'moveSelection.openDestination',
    );
  });
  async function openPanel(
    canvases: Array<{
      canvasId: string;
      title: string;
      parentSpaceId?: string;
      parentEntryNodeId?: string;
    }> = [{ canvasId: 'destination', title: 'Destination' }],
    nodes: Node[] = [
      {
        id: 'node-selected',
        type: 'note',
        position: { x: 0, y: 0 },
        data: { label: 'Selected' },
        selected: true,
      },
    ],
  ) {
    listCanvases.mockResolvedValue({
      canvases,
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    const trigger = document.createElement('button');
    container.appendChild(trigger);
    trigger.focus();
    useCanvasStore.setState({
      canvasId: 'source',
      nodes,
    });
    useCanvasStore.getState().setMoveSelectionDialogOpen(true, trigger);
    const host = document.createElement('div');
    container.appendChild(host);
    root = createRoot(host);
    await act(async () => root?.render(<MoveSelectionPopover />));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    return trigger;
  }

  function destinationSelector() {
    const selector = document.querySelector<HTMLInputElement>(
      'input[name="space-destination-search"]',
    );
    if (!selector) throw new Error('Missing destination selector');
    return selector;
  }

  function escape(target: EventTarget) {
    target.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
  }

  it('expands one level by default, keeps deeper branches collapsed and respects manual collapse during search', async () => {
    await openPanel([
      { canvasId: 'destination', title: 'Destination' },
      { canvasId: 'child', title: 'Child', parentSpaceId: 'destination' },
      { canvasId: 'grandchild', title: 'Grandchild', parentSpaceId: 'child' },
    ]);
    expect(
      document.querySelector('button[aria-label="Grandchild"]'),
    ).toBeNull();
    const expand = document.querySelector<HTMLButtonElement>(
      'button[aria-label="moveSelection.collapse"]',
    );
    expect(expand?.getAttribute('aria-expanded')).toBe('true');
    const child = document.querySelector('button[aria-label="Child"]');
    expect(child).not.toBeNull();
    expect(child?.textContent).toBe('Child');
    expect(moveCanvasSelection).not.toHaveBeenCalled();
    act(() => expand?.click());
    expect(document.querySelector('button[aria-label="Child"]')).toBeNull();
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(destinationSelector(), 'Child');
      destinationSelector().dispatchEvent(
        new Event('input', { bubbles: true }),
      );
    });
    expect(
      document.querySelector('button[aria-label="Child"]')?.textContent,
    ).toContain('Destination');
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(destinationSelector(), '');
      destinationSelector().dispatchEvent(
        new Event('input', { bubbles: true }),
      );
    });
    expect(document.querySelector('button[aria-label="Child"]')).toBeNull();
    act(() =>
      document
        .querySelector<HTMLButtonElement>(
          'button[aria-label="moveSelection.expand"]',
        )
        ?.click(),
    );
    expect(document.querySelector('button[aria-label="Child"]')).not.toBeNull();
  });

  it('disables self and descendants of owned entries inside selected Frames, not ordinary shortcuts', async () => {
    await openPanel(
      [
        { canvasId: 'source', title: 'Source' },
        {
          canvasId: 'child',
          title: 'Child',
          parentSpaceId: 'source',
          parentEntryNodeId: 'node-entry',
        },
        { canvasId: 'grandchild', title: 'Grandchild', parentSpaceId: 'child' },
        { canvasId: 'destination', title: 'Destination' },
      ],
      [
        {
          id: 'node-selected',
          type: 'frame',
          selected: true,
          position: { x: 0, y: 0 },
          data: {},
        },
        {
          id: 'node-entry',
          type: 'spacePreview',
          parentId: 'node-selected',
          position: { x: 0, y: 0 },
          data: { targetCanvasId: 'child' },
        },
        {
          id: 'node-shortcut',
          type: 'spacePreview',
          selected: true,
          position: { x: 0, y: 0 },
          data: { targetCanvasId: 'destination' },
        },
      ],
    );
    expect(
      document.querySelector<HTMLButtonElement>('button[aria-label="Source"]')
        ?.disabled,
    ).toBe(true);
    expect(
      document.querySelector<HTMLButtonElement>('button[aria-label="Child"]')
        ?.disabled,
    ).toBe(true);
    act(() =>
      document
        .querySelector<HTMLButtonElement>(
          'button[aria-label="moveSelection.expand"]',
        )
        ?.click(),
    );
    expect(
      document.querySelector<HTMLButtonElement>(
        'button[aria-label="Grandchild"]',
      )?.disabled,
    ).toBe(true);
    expect(
      document.querySelector<HTMLButtonElement>(
        'button[aria-label="Destination"]',
      )?.disabled,
    ).toBe(false);
  });

  it('opens a non-modal anchored panel, focuses the selector and restores focus on Escape', async () => {
    const trigger = await openPanel();
    expect(useCanvasStore.getState().moveSelectionAnchor).toBe(trigger);
    expect(document.querySelector('[aria-modal="true"]')).toBeNull();
    expect(document.body.style.overflow).not.toBe('hidden');
    expect(document.activeElement).toBe(destinationSelector());
    expect(document.body.textContent).not.toContain(
      'moveSelection.frameNotice',
    );
    act(() => escape(destinationSelector()));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(useCanvasStore.getState().moveSelectionAnchor).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('supports arrow navigation from search to destinations and Escape', async () => {
    const trigger = await openPanel();
    const selector = destinationSelector();
    act(() =>
      selector.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      ),
    );
    const option = document.querySelector<HTMLButtonElement>(
      '[role="dialog"] button',
    );
    expect(option).not.toBeNull();
    expect(document.activeElement).toBe(option);
    act(() => option && escape(option));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('filters destinations without exposing creation or ownership controls', async () => {
    await openPanel();
    act(() => {
      const input = destinationSelector();
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(input, 'missing');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(document.body.textContent).toContain('moveSelection.noTargets');
    expect(document.querySelector('[name="new-space-title"]')).toBeNull();
    expect(document.querySelector('[type="checkbox"]')).toBeNull();
    expect(document.querySelector('[type="submit"]')).toBeNull();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it('dismisses on outside press and resets search on reopening', async () => {
    const trigger = await openPanel();
    act(() =>
      document.body.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true }),
      ),
    );
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await act(async () =>
      useCanvasStore.getState().setMoveSelectionDialogOpen(true, trigger),
    );
    expect(destinationSelector().value).toBe('');
  });

  it('locks submission and keeps the captured selection while the move is pending', async () => {
    await openPanel();
    let finish: ((value: typeof moveResult) => void) | undefined;
    moveCanvasSelection.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('[role="dialog"] button')
        ?.click(),
    );
    act(() => {
      const panel = document.querySelector('[role="dialog"]');
      if (panel) escape(panel);
      document.body.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true }),
      );
      useCanvasStore.setState({ nodes: [] });
    });
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(destinationSelector().disabled).toBe(true);
    expect(moveCanvasSelection).toHaveBeenCalledExactlyOnceWith(
      'source',
      expect.objectContaining({
        selectedNodeIds: ['node-selected'],
        createSourcePreview: false,
      }),
    );
    await act(async () => finish?.(moveResult));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('does not send a move to a changed source after draining saves', async () => {
    await openPanel();
    drainPendingSaves.mockImplementation(async () => {
      useCanvasStore.setState({ canvasId: 'other-source' });
    });

    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('[role="dialog"] button')
        ?.click(),
    );
    expect(moveCanvasSelection).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith('moveSelection.errors.sourceStale', {
      tone: 'danger',
      duration: 0,
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('does not close a new panel when an old source request completes', async () => {
    const trigger = await openPanel();
    let finish: ((value: typeof moveResult) => void) | undefined;
    moveCanvasSelection.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('[role="dialog"] button')
        ?.click(),
    );
    await act(async () =>
      useCanvasStore.setState({ canvasId: 'another-source' }),
    );
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await act(async () =>
      useCanvasStore.getState().setMoveSelectionDialogOpen(true, trigger),
    );
    await act(async () => finish?.(moveResult));
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it.each(['clear', 'replace', 'extend'])(
    'closes when the selected nodes change: %s',
    async (change) => {
      await openPanel();
      act(() =>
        useCanvasStore.setState((state) => ({
          nodes:
            change === 'clear'
              ? state.nodes.map((node) => ({ ...node, selected: false }))
              : change === 'replace'
                ? state.nodes.map((node) => ({ ...node, id: 'different-node' }))
                : [
                    ...state.nodes,
                    {
                      id: 'additional-node',
                      type: 'note',
                      selected: true,
                      position: { x: 100, y: 0 },
                      data: {},
                    },
                  ],
        })),
      );
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(useCanvasStore.getState().moveSelectionAnchor).toBeNull();
      expect(moveCanvasSelection).not.toHaveBeenCalled();
    },
  );

  it('preserves the form when selected node geometry or data changes', async () => {
    await openPanel();
    const input = destinationSelector();
    act(() =>
      useCanvasStore.setState((state) => ({
        nodes: state.nodes.map((node) => ({
          ...node,
          position: { x: 100, y: 100 },
          data: { ...node.data, label: 'Updated' },
        })),
      })),
    );
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(destinationSelector()).toBe(input);
  });

  it.each(Object.entries(knownErrors))(
    'localizes %s without exposing error messages or details',
    async (code, suffix) => {
      await submitFailure(
        new ApiError(
          409,
          { code, message: sensitiveMessage, details: sensitiveDetails },
          'synthetic fallback',
        ),
      );
      const key = suffix
        ? `moveSelection.errors.${suffix}`
        : 'moveSelection.failed';
      expectSafeFailure(key, code);
      for (const locale of [en, zhCN]) {
        const message = suffix
          ? locale.moveSelection.errors[suffix]
          : locale.moveSelection.failed;
        expect(message).toBeTruthy();
        expect(message).not.toContain('{{');
      }
    },
  );

  it.each([
    undefined,
    '',
    '__proto__',
    'constructor',
    'toString',
    '<img src=x onerror="synthetic-malicious-code">',
    'moveSelection.errors.agentRunning',
  ])('uses the safe fallback for unrecognized code %s', async (code) => {
    await submitFailure(
      new ApiError(
        500,
        { code, message: sensitiveMessage, details: sensitiveDetails },
        'synthetic fallback',
      ),
    );
    expectSafeFailure('moveSelection.failed', code || undefined);
  });

  it.each([
    new Error(sensitiveMessage),
    new TypeError(sensitiveMessage),
    sensitiveMessage,
    {
      code: 'MOVE_AGENT_RUNNING',
      message: sensitiveMessage,
      details: sensitiveDetails,
    },
  ])('uses the safe fallback for non-ApiError failures %#', async (error) => {
    await submitFailure(error);
    expectSafeFailure('moveSelection.failed');
  });

  it.each([
    new Error(sensitiveMessage),
    new ApiError(
      409,
      { code: 'MOVE_AGENT_RUNNING', message: sensitiveMessage },
      'synthetic fallback',
    ),
  ])(
    'keeps save-drain failures generic and does not request a move %#',
    async (error) => {
      await submitFailure(error, true);
      expectSafeFailure('moveSelection.failed');
    },
  );

  it('provides reload and reconciliation guidance in both locales', () => {
    expect(en.moveSelection.failed).toContain(
      'Reload and check both the source and destination Spaces',
    );
    expect(en.moveSelection.errors.reconcile).toContain(
      'reconcile their contents before trying again',
    );
    expect(zhCN.moveSelection.failed).toContain(
      '重新加载并检查源 Space 和目标 Space',
    );
    expect(zhCN.moveSelection.errors.reconcile).toContain(
      '核对并整理两处内容后再尝试',
    );
  });

  it('renders from a stable Canvas store snapshot', () => {
    useCanvasStore.setState({
      canvasId: 'source',
      nodes: [
        {
          id: 'node-selected',
          type: 'note',
          position: { x: 0, y: 0 },
          data: { label: 'Selected' },
          selected: true,
        },
      ],
      moveSelectionDialogOpen: false,
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    expect(() => {
      act(() => root?.render(<MoveSelectionPopover />));
    }).not.toThrow();

    act(() => useCanvasStore.setState({ canvasTitle: 'Renamed' }));
    expect(container.innerHTML).toBe('');
  });

  it('lists existing Spaces without a separate creation step', async () => {
    listCanvases.mockResolvedValue({
      canvases: [{ canvasId: 'destination', title: 'Destination' }],
    });
    useCanvasStore.setState({
      canvasId: 'source',
      nodes: [
        {
          id: 'node-selected',
          type: 'note',
          position: { x: 0, y: 0 },
          data: { label: 'Selected' },
          selected: true,
        },
      ],
      moveSelectionDialogOpen: true,
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => root?.render(<MoveSelectionPopover />));
    const optionLabels = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    ).map((button) => button.textContent);
    expect(optionLabels).toEqual(['Destination']);
    expect(document.body.textContent).not.toContain(
      'moveSelection.newDestinationSection',
    );
  });

  it.each([false, true])(
    'publishes the destination only in its own workspace (switched=%s)',
    async (switchWorkspace) => {
      listCanvases.mockResolvedValue({
        canvases: [
          {
            canvasId: moveResult.destination.canvasId,
            title: moveResult.destination.title,
          },
        ],
      });
      moveCanvasSelection.mockImplementation(async () => {
        if (switchWorkspace)
          useWorkspaceStore.setState({ workspaceId: 'workspace-other' });
        listCanvases.mockResolvedValue({
          canvases: [
            {
              ...moveResult.destination,
              nodeCount: 1,
              createdAt: 1,
              updatedAt: 2345,
            },
          ],
        });
        return moveResult;
      });
      useCanvasStore.setState({
        canvasId: 'source',
        version: 3,
        nodes: [
          {
            id: 'node-selected',
            type: 'note',
            position: { x: 0, y: 0 },
            data: { label: 'Selected' },
            selected: true,
          },
        ],
        moveSelectionDialogOpen: true,
      });
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);

      await act(async () => root?.render(<MoveSelectionPopover />));
      const move = document.querySelector<HTMLButtonElement>(
        '[role="dialog"] button',
      );
      await act(async () => move?.click());

      expect(moveCanvasSelection).toHaveBeenCalledWith('source', {
        selectedNodeIds: ['node-selected'],
        destination: { kind: 'existing', canvasId: 'destination' },
        createSourcePreview: false,
        expectedSourceVersion: 3,
        expectedMovedNodeIds: ['node-selected'],
      });
      expect(useWorkspaceStore.getState().spaceTitles).toEqual(
        switchWorkspace ? {} : { destination: 'Server destination title' },
      );
      expect(useWorkspaceStore.getState().spaceSummaries).toEqual(
        switchWorkspace
          ? {}
          : { destination: { nodeCount: 1, updatedAt: 2345 } },
      );
      expect(listCanvases).toHaveBeenCalledTimes(switchWorkspace ? 1 : 2);
      expect(navigate).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    'stays in place and opens the destination only on request (workspace changed=%s)',
    async (switchWorkspace) => {
      listCanvases.mockResolvedValue({
        canvases: [{ canvasId: 'destination', title: 'Destination' }],
      });
      moveCanvasSelection.mockResolvedValue(moveResult);
      useCanvasStore.setState({
        canvasId: 'source',
        version: 3,
        nodes: [
          {
            id: 'node-selected',
            type: 'note',
            position: { x: 0, y: 0 },
            data: { label: 'Selected' },
            selected: true,
          },
        ],
        moveSelectionDialogOpen: true,
      });
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);

      await act(async () => root?.render(<MoveSelectionPopover />));
      const destination = Array.from(
        document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
      ).find((button) => button.textContent === 'Destination');
      await act(async () => destination?.click());

      expect(moveCanvasSelection).toHaveBeenCalledWith('source', {
        selectedNodeIds: ['node-selected'],
        destination: { kind: 'existing', canvasId: 'destination' },
        createSourcePreview: false,
        expectedSourceVersion: 3,
        expectedMovedNodeIds: ['node-selected'],
      });
      expect(navigate).not.toHaveBeenCalled();
      const action = vi.mocked(toast).mock.calls.at(-1)?.[1]?.action;
      expect(action).toBeDefined();
      if (switchWorkspace) useWorkspaceStore.setState({ workspaceId: 'other' });
      act(() => action?.onClick());
      if (switchWorkspace) {
        expect(navigate).not.toHaveBeenCalled();
        expect(toast).toHaveBeenLastCalledWith(
          'spaceHierarchy.workspaceChanged',
          { tone: 'warning' },
        );
      } else
        expect(navigate).toHaveBeenCalledWith('/canvas/destination', {
          state: {
            returnToSpace: 'source',
            workspaceId: 'workspace-source',
            focusNodeIds: ['moved-node'],
          },
        });
    },
  );

  it('has no source shortcut checkbox', async () => {
    listCanvases.mockResolvedValue({
      canvases: [{ canvasId: 'destination', title: 'Destination' }],
    });
    useCanvasStore.setState({
      canvasId: 'source',
      version: 3,
      nodes: [
        {
          id: 'node-selected',
          type: 'note',
          position: { x: 0, y: 0 },
          data: { label: 'Selected' },
          selected: true,
        },
      ],
      moveSelectionDialogOpen: true,
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => root?.render(<MoveSelectionPopover />));
    const checkbox = document.querySelector<HTMLInputElement>(
      'input[type="checkbox"]',
    );
    expect(checkbox).toBeNull();
  });

  describe('preview workspace cleanup on move', () => {
    const moveClosureNodes: Node[] = [
      {
        id: 'frame-1',
        type: 'frame',
        position: { x: 0, y: 0 },
        data: { label: 'Frame' },
        selected: true,
      },
      {
        id: 'pdf-child',
        type: 'pdf',
        parentId: 'frame-1',
        position: { x: 10, y: 10 },
        data: { label: 'Paper', noteNodeId: 'pdf-hidden-note' },
      },
      {
        id: 'pdf-hidden-note',
        type: 'note',
        hidden: true,
        position: { x: 0, y: 0 },
        data: { content: 'Hidden note' },
      },
      {
        id: 'question-child',
        type: 'question',
        parentId: 'frame-1',
        position: { x: 20, y: 20 },
        data: { label: 'Agent', threadId: 'thread-q1' },
      },
      {
        id: 'kept-note',
        type: 'note',
        position: { x: 300, y: 0 },
        data: { label: 'Kept' },
      },
    ];

    function seedObservedMovedQuestion() {
      useRemoteConversationOwnerStore.setState({
        entries: {
          known: {
            lastKnownOwner: {
              canvasId: 'source',
              nodeId: 'question-child',
              threadId: 'thread-q1',
              spaceTitle: 'Source',
              source: {
                hasAuthoredContent: true,
                agentBinding: { kind: 'internal' },
              },
            },
          },
        },
      });
    }

    it('closes moved root, Frame descendant, hidden PDF Note, and Question previews and collapses an emptied panel even when SSE arrives first', async () => {
      seedObservedMovedQuestion();
      useCanvasStore.setState({
        canvasId: 'source',
        version: 4,
        nodes: moveClosureNodes,
      });
      const preview = usePreviewWorkspaceStore.getState();
      preview.loadForCanvas('source');
      preview.openPreviewTarget({
        kind: 'node',
        canvasId: 'source',
        nodeId: 'pdf-child',
      });
      preview.openPreviewTarget({
        kind: 'node',
        canvasId: 'source',
        nodeId: 'pdf-hidden-note',
      });
      preview.openPreviewTarget(
        {
          kind: 'node',
          canvasId: 'source',
          nodeId: 'question-child',
        },
        { openToSide: true },
      );
      usePanelStore.setState({
        isRightCollapsed: false,
        isPreviewFullscreen: true,
      });

      listCanvases.mockResolvedValue({ canvases: [] });
      moveCanvasSelection.mockImplementation(async () => {
        // Simulate server SSE DELETE_NODES broadcast arriving before HTTP resolves.
        usePreviewWorkspaceStore.getState().validate(new Set(['kept-note']));
        return {
          ...moveResult,
          movedNodeCount: 4,
          movedConversationCount: 1,
          roots: [
            {
              sourceNodeId: 'frame-1',
              destinationNodeId: 'dest-frame-1',
              label: 'Frame',
            },
          ],
        };
      });

      const ok = await moveNodesToSpace(
        'source',
        ['frame-1'],
        { kind: 'existing', canvasId: 'destination' },
        navigate,
      );

      expect(ok).toBe(true);
      expect(usePreviewWorkspaceStore.getState().workspace.tabs).toEqual({});
      expect(usePreviewWorkspaceStore.getState().workspace.groups).toHaveLength(
        1,
      );
      expect(usePanelStore.getState()).toMatchObject({
        isRightCollapsed: true,
        isPreviewFullscreen: false,
      });
    });

    it('closes moved tabs while keeping unmoved node, chat, url, file, and third-Space conversation tabs open', async () => {
      seedObservedMovedQuestion();
      useCanvasStore.setState({
        canvasId: 'source',
        version: 4,
        nodes: moveClosureNodes,
      });
      const preview = usePreviewWorkspaceStore.getState();
      preview.loadForCanvas('source');
      preview.openPreviewTarget({
        kind: 'conversation',
        canvasId: 'source',
        nodeId: 'question-child',
        threadId: 'thread-q1',
      });
      const keptNodeTab = preview.openPreviewTarget({
        kind: 'node',
        canvasId: 'source',
        nodeId: 'kept-note',
      });
      const chatTab = preview.openPreviewTarget({
        kind: 'chat',
        canvasId: 'source',
        threadId: 'thread-unbound',
      });
      const urlTab = preview.openPreviewTarget({
        kind: 'url',
        canvasId: 'source',
        url: 'https://example.com/',
      });
      const fileTab = preview.openPreviewTarget({
        kind: 'file',
        canvasId: 'source',
        agentletId: 'device-1',
        path: '/workspace/readme.md',
      });
      const thirdSpaceConvTab = preview.openPreviewTarget({
        kind: 'conversation',
        canvasId: 'third-space',
        nodeId: 'question-child',
        threadId: 'thread-third',
      });
      usePanelStore.setState({ isRightCollapsed: false });

      listCanvases.mockResolvedValue({ canvases: [] });
      moveCanvasSelection.mockResolvedValue(moveResult);

      const ok = await moveNodesToSpace(
        'source',
        ['frame-1'],
        { kind: 'existing', canvasId: 'destination' },
        navigate,
      );

      expect(ok).toBe(true);
      expect(
        Object.keys(usePreviewWorkspaceStore.getState().workspace.tabs),
      ).toEqual([keptNodeTab, chatTab, urlTab, fileTab, thirdSpaceConvTab]);
      expect(usePanelStore.getState().isRightCollapsed).toBe(false);
    });

    it('leaves source previews and panel state intact when the move fails', async () => {
      useCanvasStore.setState({
        canvasId: 'source',
        version: 4,
        nodes: moveClosureNodes,
      });
      const preview = usePreviewWorkspaceStore.getState();
      preview.loadForCanvas('source');
      const tabId = preview.openPreviewTarget({
        kind: 'node',
        canvasId: 'source',
        nodeId: 'pdf-child',
      });
      usePanelStore.setState({ isRightCollapsed: false });

      moveCanvasSelection.mockRejectedValue(
        new ApiError(
          409,
          { code: 'MOVE_AGENT_RUNNING', message: 'busy' },
          'busy',
        ),
      );

      const ok = await moveNodesToSpace(
        'source',
        ['frame-1'],
        { kind: 'existing', canvasId: 'destination' },
        navigate,
      );

      expect(ok).toBe(false);
      expect(
        Object.keys(usePreviewWorkspaceStore.getState().workspace.tabs),
      ).toEqual([tabId]);
      expect(usePanelStore.getState().isRightCollapsed).toBe(false);
    });
  });

  describe('3-tier warning confirmation and named blockers', () => {
    it('prompts with aggregated Tier 2 resolutions and retries with confirmation flags + expanded PDF closure', async () => {
      useCanvasStore.setState({
        canvasId: 'source',
        version: 7,
        nodes: [
          {
            id: 'node-pdf',
            type: 'pdf',
            position: { x: 100, y: 100 },
            data: { label: 'Paper PDF', noteNodeId: 'node-notes' },
          },
          {
            id: 'node-notes',
            type: 'note',
            position: { x: 0, y: 0 },
            data: { label: 'Paper Notes' },
            selected: true,
          },
          {
            id: 'node-agent',
            type: 'question',
            position: { x: 300, y: 100 },
            data: { label: 'Review Agent', threadId: 't-1' },
            selected: true,
          },
        ],
      });
      const preview = usePreviewWorkspaceStore.getState();
      preview.loadForCanvas('source');
      preview.openPreviewTarget({
        kind: 'node',
        canvasId: 'source',
        nodeId: 'node-pdf',
      });

      moveCanvasSelection
        .mockRejectedValueOnce(
          new ApiError(
            409,
            {
              code: 'MOVE_AGENT_PENDING_CHANGES',
              message: 'Pending changes',
              details: {
                kind: 'resolution_required',
                pendingChanges: {
                  changeCount: 2,
                  affectedNodes: [
                    {
                      nodeId: 'node-agent',
                      label: 'Review Agent',
                      nodeType: 'question',
                    },
                  ],
                },
                linkedPdfNotes: [
                  {
                    noteNode: {
                      nodeId: 'node-notes',
                      label: 'Paper Notes',
                      nodeType: 'note',
                    },
                    pdfNode: {
                      nodeId: 'node-pdf',
                      label: 'Paper PDF',
                      nodeType: 'pdf',
                    },
                  },
                ],
                missingArtifacts: {
                  affectedNodes: [
                    {
                      nodeId: 'node-pdf',
                      label: 'Paper PDF',
                      nodeType: 'pdf',
                    },
                  ],
                },
              },
            },
            'Pending changes',
          ),
        )
        .mockResolvedValueOnce({
          ...moveResult,
          movedNodeCount: 3,
          movedConversationCount: 1,
        });

      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      await act(async () => root?.render(<MoveConfirmationModal />));

      const lifecycleRunSpy = vi.spyOn(pageLifecycle, 'run');
      let pendingPromise: Promise<boolean> | undefined;
      await act(async () => {
        pendingPromise = moveNodesToSpace(
          'source',
          ['node-notes', 'node-agent'],
          { kind: 'new', title: 'Child Space', asChild: true },
          navigate,
        );
      });

      expect(moveCanvasSelection).toHaveBeenCalledTimes(1);
      // First lifecycle.run('updating') must already be settled while modal awaits user confirmation
      expect(lifecycleRunSpy).toHaveBeenCalledTimes(1);
      await expect(
        lifecycleRunSpy.mock.results[0]?.value,
      ).resolves.toMatchObject({ kind: 'confirm_required' });
      expect(document.body.textContent).toContain('Review Agent');
      expect(document.body.textContent).toContain(
        'moveSelection.confirmDialog.confirm',
      );

      const confirmButton = Array.from(
        document.querySelectorAll<HTMLButtonElement>('button'),
      ).find(
        (btn) => btn.textContent === 'moveSelection.confirmDialog.confirm',
      );
      expect(confirmButton).toBeDefined();
      await act(async () => confirmButton?.click());

      expect(await pendingPromise).toBe(true);
      expect(moveCanvasSelection).toHaveBeenCalledTimes(2);
      expect(moveCanvasSelection).toHaveBeenNthCalledWith(2, 'source', {
        selectedNodeIds: ['node-notes', 'node-agent'],
        destination: { kind: 'new', title: 'Child Space', asChild: true },
        createSourcePreview: true,
        expectedSourceVersion: 7,
        expectedMovedNodeIds: ['node-notes', 'node-agent', 'node-pdf'],
        acceptPendingChanges: true,
        includeLinkedPdfOwners: true,
        allowMissingArtifacts: true,
      });
      // Co-moved PDF tab in Preview Workspace is also closed!
      expect(usePreviewWorkspaceStore.getState().workspace.tabs).toEqual({});
    });

    it('aborts cleanly without a second request or error toast when confirmation is cancelled', async () => {
      useCanvasStore.setState({
        canvasId: 'source',
        version: 2,
        nodes: [
          {
            id: 'node-agent',
            type: 'question',
            position: { x: 0, y: 0 },
            data: { label: 'Agent', threadId: 't-1' },
            selected: true,
          },
        ],
      });
      moveCanvasSelection.mockRejectedValueOnce(
        new ApiError(
          409,
          {
            code: 'MOVE_AGENT_PENDING_CHANGES',
            message: 'Pending changes',
            details: {
              kind: 'resolution_required',
              pendingChanges: {
                changeCount: 1,
                affectedNodes: [
                  {
                    nodeId: 'node-agent',
                    label: 'Agent',
                    nodeType: 'question',
                  },
                ],
              },
            },
          },
          'Pending changes',
        ),
      );

      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      await act(async () => root?.render(<MoveConfirmationModal />));

      let pendingPromise: Promise<boolean> | undefined;
      await act(async () => {
        pendingPromise = moveNodesToSpace(
          'source',
          ['node-agent'],
          { kind: 'existing', canvasId: 'destination' },
          navigate,
        );
      });

      const cancelButton = Array.from(
        document.querySelectorAll<HTMLButtonElement>('button'),
      ).find((btn) => btn.textContent === 'moveSelection.confirmDialog.cancel');
      expect(cancelButton).toBeDefined();
      await act(async () => cancelButton?.click());

      expect(await pendingPromise).toBe(false);
      expect(moveCanvasSelection).toHaveBeenCalledTimes(1);
      expect(toast).not.toHaveBeenCalled();
    });

    it('names offending nodes on Tier 3 hard blocks and auto-resyncs connected canvas on MOVE_SOURCE_STALE', async () => {
      useCanvasStore.setState({
        canvasId: 'source',
        version: 5,
        nodes: [
          {
            id: 'node-agent',
            type: 'question',
            position: { x: 0, y: 0 },
            data: { label: 'Busy Research Agent', threadId: 't-1' },
            selected: true,
          },
        ],
      });

      moveCanvasSelection.mockRejectedValueOnce(
        new ApiError(
          409,
          {
            code: 'MOVE_AGENT_RUNNING',
            message: sensitiveMessage,
            details: {
              kind: 'blocked',
              blockingNodes: [
                {
                  nodeId: 'node-agent',
                  label: 'Busy Research Agent',
                  nodeType: 'question',
                },
              ],
            },
          },
          'busy',
        ),
      );

      const ok = await moveNodesToSpace(
        'source',
        ['node-agent'],
        { kind: 'existing', canvasId: 'destination' },
        navigate,
      );
      expect(ok).toBe(false);
      expect(toast).toHaveBeenLastCalledWith(
        'moveSelection.errorsNamed.agentRunning:“Busy Research Agent”',
        { tone: 'danger', duration: 0 },
      );

      // Connected SSE sync store triggers automatic resync on genuine MOVE_SOURCE_STALE
      useCanvasSyncStore.setState({ canvasId: 'source' });
      moveCanvasSelection.mockRejectedValueOnce(
        new ApiError(
          409,
          { code: 'MOVE_SOURCE_STALE', message: sensitiveMessage },
          'stale',
        ),
      );
      await moveNodesToSpace(
        'source',
        ['node-agent'],
        { kind: 'existing', canvasId: 'destination' },
        navigate,
      );
      expect(requestCanvasResync).toHaveBeenCalledExactlyOnceWith('source');
    });

    it('requires Save / Discard / Cancel before moving a Data Node (including Frame descendants) with an unsaved preview draft', async () => {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      await act(async () => root?.render(<DataDraftResolutionModal />));

      const draftKey = dataPreviewDraftKey('source', 'node-data-child')!;
      const setupFrameWithDirtyDataChild = () => {
        act(() => {
          useCanvasStore.setState({
            canvasId: 'source',
            version: 7,
            nodes: [
              {
                id: 'frame-1',
                type: 'frame',
                position: { x: 0, y: 0 },
                data: { label: 'Config Frame' },
                selected: true,
              },
              {
                id: 'node-data-child',
                type: 'data',
                parentId: 'frame-1',
                position: { x: 24, y: 40 },
                data: { label: 'Config JSON', rev: 'rev-4' },
              },
            ],
          });
          const preview = usePreviewWorkspaceStore.getState();
          preview.loadForCanvas('source');
          preview.openPreviewTarget(
            { kind: 'node', canvasId: 'source', nodeId: 'node-data-child' },
            { transient: false },
          );
          useDataPreviewDraftStore.getState().setSession(draftKey, {
            draftText: '{"env": "staging"}',
            baselineText: '{\n  "env": "dev"\n}',
            baseRev: 'rev-4',
            activeSchema: null,
            conflict: null,
            saveError: null,
          });
        });
      };

      // 1. Cancel aborts before issuing moveCanvasSelection and preserves the draft + preview tab.
      setupFrameWithDirtyDataChild();
      let cancelMove!: Promise<boolean>;
      await act(async () => {
        cancelMove = moveNodesToSpace(
          'source',
          ['frame-1'],
          { kind: 'existing', canvasId: 'destination' },
          navigate,
        );
      });
      const cancelBtn = document.querySelector<HTMLButtonElement>(
        '[data-testid="data-draft-resolution-cancel"]',
      );
      expect(cancelBtn).not.toBeNull();
      await act(async () => cancelBtn?.click());

      expect(await cancelMove).toBe(false);
      expect(putNodeContent).not.toHaveBeenCalled();
      expect(moveCanvasSelection).not.toHaveBeenCalled();
      expect(
        useDataPreviewDraftStore.getState().sessions[draftKey]?.draftText,
      ).toBe('{"env": "staging"}');
      expect(
        Object.keys(usePreviewWorkspaceStore.getState().workspace.tabs),
      ).toHaveLength(1);

      // 2. Save persists normalized JSON before issuing moveCanvasSelection.
      const callOrder: string[] = [];
      putNodeContent.mockImplementation(async () => {
        callOrder.push('putNodeContent');
        useCanvasStore.setState({ version: 8 });
        return { rev: 'rev-5' };
      });
      moveCanvasSelection.mockImplementation(async () => {
        callOrder.push('moveCanvasSelection');
        return {
          ...moveResult,
          roots: [
            {
              sourceNodeId: 'frame-1',
              destinationNodeId: 'moved-frame-1',
              label: 'Config Frame',
            },
          ],
        };
      });

      let saveMove!: Promise<boolean>;
      await act(async () => {
        saveMove = moveNodesToSpace(
          'source',
          ['frame-1'],
          { kind: 'existing', canvasId: 'destination' },
          navigate,
        );
      });
      const saveBtn = document.querySelector<HTMLButtonElement>(
        '[data-testid="data-draft-resolution-save"]',
      );
      expect(saveBtn).not.toBeNull();
      await act(async () => saveBtn?.click());

      expect(await saveMove).toBe(true);
      expect(callOrder).toEqual(['putNodeContent', 'moveCanvasSelection']);
      expect(putNodeContent).toHaveBeenCalledExactlyOnceWith(
        'source',
        'node-data-child',
        {
          nodeType: 'data',
          content: '{\n  "env": "staging"\n}',
          expectRev: 'rev-4',
        },
      );
      expect(moveCanvasSelection).toHaveBeenCalledWith(
        'source',
        expect.objectContaining({
          expectedSourceVersion: 8,
          expectedMovedNodeIds: ['frame-1', 'node-data-child'],
        }),
      );
      expect(
        useDataPreviewDraftStore.getState().sessions[draftKey],
      ).toBeUndefined();

      // 3. Discard clears the dirty draft without saving and proceeds with moveCanvasSelection.
      putNodeContent.mockClear();
      moveCanvasSelection.mockClear();
      setupFrameWithDirtyDataChild();
      let discardMove!: Promise<boolean>;
      await act(async () => {
        discardMove = moveNodesToSpace(
          'source',
          ['frame-1'],
          { kind: 'existing', canvasId: 'destination' },
          navigate,
        );
      });
      const discardBtn = document.querySelector<HTMLButtonElement>(
        '[data-testid="data-draft-resolution-discard"]',
      );
      expect(discardBtn).not.toBeNull();
      await act(async () => discardBtn?.click());

      expect(await discardMove).toBe(true);
      expect(putNodeContent).not.toHaveBeenCalled();
      expect(moveCanvasSelection).toHaveBeenCalledTimes(1);
      expect(
        useDataPreviewDraftStore.getState().sessions[draftKey],
      ).toBeUndefined();
    });
  });

  it('moves explicit target node IDs from Studio even when no nodes have selected=true', async () => {
    listCanvases.mockResolvedValue({
      canvases: [{ canvasId: 'destination', title: 'Destination' }],
    });
    moveCanvasSelection.mockResolvedValue({
      movedNodeCount: 1,
      movedConversationCount: 0,
      destination: {
        canvasId: 'destination',
        title: 'Destination',
      },
      roots: [
        {
          sourceNodeId: 'node-explicit',
          destinationNodeId: 'moved-node',
        },
      ],
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    const trigger = document.createElement('button');
    container.appendChild(trigger);
    useCanvasStore.setState({
      canvasId: 'source',
      version: 1,
      nodes: [
        {
          id: 'node-explicit',
          type: 'note',
          position: { x: 0, y: 0 },
          data: { label: 'Explicit Studio Note' },
          selected: false,
        },
      ],
    });
    useCanvasStore
      .getState()
      .setMoveSelectionDialogOpen(true, trigger, ['node-explicit']);

    const host = document.createElement('div');
    container.appendChild(host);
    root = createRoot(host);
    await act(async () => root?.render(<MoveSelectionPopover />));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const destButton = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Destination"]',
    );
    expect(destButton).not.toBeNull();
    await act(async () => destButton?.click());

    expect(moveCanvasSelection).toHaveBeenCalledWith(
      'source',
      expect.objectContaining({
        selectedNodeIds: ['node-explicit'],
        destination: { kind: 'existing', canvasId: 'destination' },
      }),
    );
    expect(useCanvasStore.getState().moveSelectionDialogOpen).toBe(false);
    expect(useCanvasStore.getState().moveSelectionTargetIds).toBeNull();
  });
});
