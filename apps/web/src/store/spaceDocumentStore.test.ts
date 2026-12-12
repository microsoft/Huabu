// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import useCanvasStore from '@/store/canvasStore';
import { useDataPreviewDraftStore } from '@/store/dataPreviewDraftStore';
import { getNoteImageSizes } from '@/store/noteImageSizesStore';
import {
  addSpaceNode,
  adoptSpaceRemoteNodeContent,
  awaitSpaceNodeCreation,
  deleteSpaceNodes,
  discardPooledSpaceSaves,
  drainPooledSpaceSaves,
  drainSpacePendingSaves,
  ensureSpaceLoaded,
  getSpaceSnapshot,
  hasUnsavedPooledSpaceEdits,
  retainSpaceDocument,
  saveSpaceForSubmission,
  updateSpaceNodeData,
  useSpaceDocumentStore,
} from '@/store/spaceDocumentStore';
import { useWorkspaceStore } from '@/store/workspaceStore';

import type * as CanvasApi from '@/api/canvas';

const apiMocks = vi.hoisted(() => ({
  getCanvas: vi.fn(),
  executeCommands: vi.fn(),
  putNodeContent: vi.fn(),
  getNodeContent: vi.fn(),
  subscribe: vi.fn(),
  getContentChanges: vi.fn(),
}));

vi.mock('@/api/canvas', async (importActual) => ({
  ...(await importActual<typeof CanvasApi>()),
  getCanvas: apiMocks.getCanvas,
  putNodeContent: apiMocks.putNodeContent,
  getNodeContent: apiMocks.getNodeContent,
  postCanvasExecute: apiMocks.executeCommands,
}));
vi.mock('@/store/canvasSyncSubscription', () => ({
  subscribeCanvasSync: apiMocks.subscribe,
}));
vi.mock('@/api/canvasSync', () => ({
  getCanvasContentChanges: apiMocks.getContentChanges,
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const applied = {
  fromVersion: 1,
  toVersion: 2,
  edits: [{ applied: true, results: [] }],
  pendingEffects: {},
};

describe('spaceDocumentStore pooled save draining and discard', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    useWorkspaceStore.setState({ workspaceId: 'test-workspace' });
    apiMocks.subscribe.mockReturnValue(() => {});
    apiMocks.executeCommands.mockResolvedValue(applied);
    useSpaceDocumentStore.getState().resetAll();
    useDataPreviewDraftStore.setState({ sessions: {} });
    useCanvasStore.setState({
      canvasId: 'primary-space',
      nodes: [],
      edges: [],
    });
    apiMocks.getCanvas.mockResolvedValue({
      id: 'pooled-space',
      title: 'Pooled Space',
      version: 1,
      basis: null,
      contentPosition: null,
      access: { write: true },
      nodeContentRevisions: { 'note-1': 'rev-1' },
      state: {
        nodes: [
          {
            id: 'note-1',
            type: 'note',
            position: { x: 0, y: 0 },
            data: { content: 'initial' },
          },
        ],
        edges: [],
      },
    });
    retainSpaceDocument('pooled-space');
  });

  afterEach(() => {
    useSpaceDocumentStore.getState().resetAll();
    useDataPreviewDraftStore.setState({ sessions: {} });
    vi.useRealTimers();
  });

  it('rejects drainPooledSpaceSaves, drainSpacePendingSaves, and saveSpaceForSubmission when pooled content saves fail, then succeeds on retry', async () => {
    await ensureSpaceLoaded('pooled-space');
    apiMocks.putNodeContent.mockRejectedValueOnce(new Error('network down'));

    updateSpaceNodeData('pooled-space', 'note-1', { content: 'edited' });
    expect(hasUnsavedPooledSpaceEdits()).toBe(true);

    await expect(drainPooledSpaceSaves()).rejects.toThrow(
      'Content saves failed for Canvas pooled-space',
    );
    expect(hasUnsavedPooledSpaceEdits()).toBe(true);

    apiMocks.putNodeContent.mockRejectedValueOnce(new Error('still offline'));
    await expect(saveSpaceForSubmission('pooled-space')).rejects.toThrow();

    apiMocks.putNodeContent.mockRejectedValueOnce(new Error('still offline 2'));
    await expect(drainSpacePendingSaves('pooled-space')).rejects.toThrow(
      'Content saves failed for Canvas pooled-space',
    );

    apiMocks.putNodeContent.mockResolvedValueOnce({ revision: 'rev-2' });
    await expect(drainPooledSpaceSaves()).resolves.toBeUndefined();
    expect(hasUnsavedPooledSpaceEdits()).toBe(false);
  });

  it('discards unsaved pooled content and dirty Data drafts via discardPooledSpaceSaves', async () => {
    await ensureSpaceLoaded('pooled-space');
    apiMocks.putNodeContent.mockRejectedValueOnce(new Error('network down'));

    updateSpaceNodeData('pooled-space', 'note-1', { content: 'unsaved' });
    await expect(drainPooledSpaceSaves()).rejects.toThrow(
      'Content saves failed for Canvas pooled-space',
    );

    useDataPreviewDraftStore.getState().setSession('pooled-space:data-1', {
      draftText: '{"x":2}',
      baselineText: '{"x":1}',
      baseRev: 'r1',
      activeSchema: null,
      saveError: null,
      conflict: null,
    });

    await discardPooledSpaceSaves();
    expect(hasUnsavedPooledSpaceEdits()).toBe(false);
    expect(useDataPreviewDraftStore.getState().sessions).toEqual({});
    expect(
      useSpaceDocumentStore.getState().documents['pooled-space'],
    ).toBeUndefined();
  });

  it('drains pooled structure and content before publishing primary ownership', async () => {
    await ensureSpaceLoaded('pooled-space');
    useCanvasStore.setState({ canvasId: '', isLoading: false });
    const structure = deferred<typeof applied>();
    apiMocks.executeCommands.mockReturnValueOnce(structure.promise);
    apiMocks.putNodeContent.mockRejectedValueOnce(new Error('offline'));
    updateSpaceNodeData('pooled-space', 'note-1', {
      style: { accent: 'amber' },
      content: 'unsaved draft',
    });

    const loading = useCanvasStore.getState().loadCanvas('pooled-space');
    await vi.waitFor(() =>
      expect(apiMocks.executeCommands).toHaveBeenCalledOnce(),
    );
    expect(useCanvasStore.getState().canvasId).toBe('');
    expect(apiMocks.getCanvas).toHaveBeenCalledTimes(1);
    structure.resolve(applied);
    await expect(loading).resolves.toBe('failed');
    expect(useCanvasStore.getState().canvasId).toBe('');
    expect(getSpaceSnapshot('pooled-space').nodes[0].data.content).toBe(
      'unsaved draft',
    );
    expect(hasUnsavedPooledSpaceEdits()).toBe(true);

    apiMocks.putNodeContent.mockResolvedValueOnce({ revision: 'rev-2' });
    await expect(
      useCanvasStore.getState().loadCanvas('pooled-space'),
    ).resolves.toBe('loaded');
    expect(useCanvasStore.getState().canvasId).toBe('pooled-space');
    expect(apiMocks.putNodeContent).toHaveBeenCalledTimes(2);
  });

  it('makes a missing pooled Space read-only without erasing its local text', async () => {
    await ensureSpaceLoaded('pooled-space');
    updateSpaceNodeData('pooled-space', 'note-1', { content: 'recover me' });
    apiMocks.getCanvas.mockResolvedValueOnce(null);
    await ensureSpaceLoaded('pooled-space', { force: true });

    expect(getSpaceSnapshot('pooled-space')).toMatchObject({
      notFound: true,
      canWrite: false,
    });
    updateSpaceNodeData('pooled-space', 'note-1', { content: 'lost' });
    deleteSpaceNodes('pooled-space', ['note-1']);
    addSpaceNode('pooled-space', { id: 'node-new', nodeType: 'note' });
    expect(getSpaceSnapshot('pooled-space').nodes).toHaveLength(1);
    expect(getSpaceSnapshot('pooled-space').nodes[0].data.content).toBe(
      'recover me',
    );
    expect(apiMocks.executeCommands).not.toHaveBeenCalled();
    expect(getSpaceSnapshot('not-loaded').canWrite).toBe(false);
  });

  it.each(['stream', 'reload'])(
    'retains a deleted Data node and JSON draft until explicit discard (%s)',
    async (source) => {
      await ensureSpaceLoaded('pooled-space');
      useDataPreviewDraftStore.getState().setSession('pooled-space:note-1', {
        draftText: '{"x":2}',
        baselineText: '{"x":1}',
        baseRev: 'r1',
        activeSchema: null,
        saveError: null,
        conflict: null,
      });
      if (source === 'stream') {
        apiMocks.subscribe.mock.calls[0][1]({
          type: 'update',
          data: {
            fromVersion: 1,
            toVersion: 2,
            deltas: [
              {
                type: 'DELETE_NODE',
                node: getSpaceSnapshot('pooled-space').nodes[0],
              },
            ],
          },
        });
      } else {
        apiMocks.getCanvas.mockResolvedValueOnce({
          title: 'Pooled Space',
          version: 2,
          state: { nodes: [], edges: [] },
        });
        await ensureSpaceLoaded('pooled-space', { force: true });
      }
      expect(getSpaceSnapshot('pooled-space').nodes).toHaveLength(1);
      expect(
        useDataPreviewDraftStore.getState().sessions['pooled-space:note-1']
          .draftText,
      ).toBe('{"x":2}');

      useDataPreviewDraftStore.getState().clearSession('pooled-space:note-1');
      await Promise.resolve();
      expect(getSpaceSnapshot('pooled-space').nodes).toHaveLength(0);
    },
  );

  it.each(['resolve', 'reject'] as const)(
    'ignores a stale workspace load on %s',
    async (outcome) => {
      const loading = deferred<unknown>();
      apiMocks.getCanvas.mockReturnValueOnce(loading.promise);
      const pending = ensureSpaceLoaded('pooled-space');
      useWorkspaceStore.setState({ workspaceId: 'other-workspace' });
      await ensureSpaceLoaded('pooled-space');
      const current =
        useSpaceDocumentStore.getState().documents['pooled-space'];
      if (outcome === 'resolve')
        loading.resolve({
          title: 'stale',
          version: 99,
          state: { nodes: [], edges: [] },
        });
      else loading.reject(new Error('stale failure'));
      await pending;
      expect(useSpaceDocumentStore.getState().documents['pooled-space']).toBe(
        current,
      );
    },
  );

  it('retries the identical failed structural request and blocks draining until it succeeds', async () => {
    await ensureSpaceLoaded('pooled-space');
    apiMocks.executeCommands.mockRejectedValueOnce(new Error('offline'));
    deleteSpaceNodes('pooled-space', ['note-1']);
    await expect(drainSpacePendingSaves('pooled-space')).rejects.toThrow(
      'offline',
    );
    apiMocks.executeCommands.mockRejectedValueOnce(new Error('offline again'));
    await expect(drainSpacePendingSaves('pooled-space')).rejects.toThrow(
      'offline again',
    );
    expect(hasUnsavedPooledSpaceEdits()).toBe(true);
    expect(apiMocks.executeCommands.mock.calls[1][1]).toEqual(
      apiMocks.executeCommands.mock.calls[0][1],
    );
    await drainSpacePendingSaves('pooled-space');
    expect(apiMocks.executeCommands.mock.calls[2][1]).toEqual(
      apiMocks.executeCommands.mock.calls[0][1],
    );
    expect(hasUnsavedPooledSpaceEdits()).toBe(false);
  });

  it('waits for node creation before saving its edited content', async () => {
    await ensureSpaceLoaded('pooled-space');
    const creation = deferred<typeof applied>();
    apiMocks.executeCommands.mockReturnValueOnce(creation.promise);
    apiMocks.putNodeContent.mockResolvedValue({ revision: 'rev-2' });
    addSpaceNode('pooled-space', {
      id: 'node-new',
      nodeType: 'note',
      data: { content: 'initial' },
    });
    updateSpaceNodeData('pooled-space', 'node-new', { content: 'changed' });
    const drain = drainSpacePendingSaves('pooled-space');
    await Promise.resolve();
    expect(apiMocks.putNodeContent).not.toHaveBeenCalled();
    creation.resolve(applied);
    await drain;
    await awaitSpaceNodeCreation('pooled-space', 'node-new');
    expect(apiMocks.putNodeContent).toHaveBeenCalledOnce();
  });

  it('shares one retry between concurrent drains and the creation barrier', async () => {
    await ensureSpaceLoaded('pooled-space');
    const first = deferred<typeof applied>();
    apiMocks.executeCommands.mockReturnValueOnce(first.promise);
    addSpaceNode('pooled-space', {
      id: 'node-new',
      nodeType: 'note',
      data: { content: 'initial' },
    });
    updateSpaceNodeData('pooled-space', 'node-new', { content: 'changed' });
    const firstDrain = drainSpacePendingSaves('pooled-space');
    first.reject(new Error('offline'));
    await expect(firstDrain).rejects.toThrow('offline');

    const retry = deferred<typeof applied>();
    apiMocks.executeCommands.mockReturnValueOnce(retry.promise);
    apiMocks.putNodeContent.mockResolvedValue({ revision: 'rev-2' });
    const drain1 = drainSpacePendingSaves('pooled-space');
    const drain2 = drainSpacePendingSaves('pooled-space');
    await Promise.resolve();
    expect(apiMocks.executeCommands).toHaveBeenCalledTimes(2);
    expect(apiMocks.executeCommands.mock.calls[1][1]).toEqual(
      apiMocks.executeCommands.mock.calls[0][1],
    );
    expect(apiMocks.putNodeContent).not.toHaveBeenCalled();
    retry.resolve(applied);
    await Promise.all([drain1, drain2]);
    expect(apiMocks.executeCommands).toHaveBeenCalledTimes(2);
    expect(apiMocks.putNodeContent).toHaveBeenCalledOnce();
  });

  it('keeps content on a refused creation dirty and never saves it before creation', async () => {
    await ensureSpaceLoaded('pooled-space');
    const creation = deferred<unknown>();
    apiMocks.executeCommands.mockReturnValueOnce(creation.promise);
    addSpaceNode('pooled-space', {
      id: 'node-new',
      nodeType: 'note',
      data: { content: 'initial' },
    });
    updateSpaceNodeData('pooled-space', 'node-new', { content: 'draft' });
    const drain = drainSpacePendingSaves('pooled-space');
    creation.resolve({
      ...applied,
      edits: [{ applied: false, results: [], reason: 'stale-parent' }],
    });
    await expect(drain).rejects.toThrow('refused');
    await expect(drainSpacePendingSaves('pooled-space')).rejects.toThrow(
      'refused',
    );
    await expect(
      awaitSpaceNodeCreation('pooled-space', 'node-new'),
    ).rejects.toThrow('refused');
    expect(
      useSpaceDocumentStore
        .getState()
        .documents['pooled-space'].nodes.find((n) => n.id === 'node-new')?.data
        .content,
    ).toBe('draft');
    expect(apiMocks.putNodeContent).not.toHaveBeenCalled();
  });

  it('reconciles a refused edit without losing subsequent optimistic changes or unsaved content', async () => {
    await ensureSpaceLoaded('pooled-space');
    const first = deferred<unknown>();
    apiMocks.executeCommands.mockReturnValueOnce(first.promise);
    updateSpaceNodeData('pooled-space', 'note-1', { style: { accent: 'red' } });
    updateSpaceNodeData('pooled-space', 'note-1', {
      style: { fontSize: 24 },
      content: 'draft',
    });
    first.resolve({
      ...applied,
      edits: [{ applied: false, results: [], reason: 'stale-parent' }],
    });
    await expect(drainSpacePendingSaves('pooled-space')).rejects.toThrow(
      'refused',
    );
    const node =
      useSpaceDocumentStore.getState().documents['pooled-space'].nodes[0];
    expect(node.data.content).toBe('draft');
    expect(node.data.style).toEqual({ fontSize: 24 });
    expect(apiMocks.executeCommands).toHaveBeenCalledOnce();
    expect(hasUnsavedPooledSpaceEdits()).toBe(true);
    apiMocks.putNodeContent.mockResolvedValue({ revision: 'rev-2' });
    await drainSpacePendingSaves('pooled-space');
    expect(apiMocks.executeCommands).toHaveBeenCalledTimes(2);
  });

  it('applies remote structural fields while retaining dirty local content', async () => {
    await ensureSpaceLoaded('pooled-space');
    updateSpaceNodeData('pooled-space', 'note-1', { content: 'draft' });
    const onEvent = apiMocks.subscribe.mock.calls[0][1];
    onEvent({
      type: 'update',
      data: {
        fromVersion: 1,
        toVersion: 2,
        deltas: [
          {
            type: 'REPLACE_NODE',
            prev: {
              id: 'note-1',
              position: { x: 0, y: 0 },
              data: { content: 'initial' },
            },
            next: {
              id: 'note-1',
              position: { x: 42, y: 3 },
              data: { content: 'remote', label: 'remote title', paintKey: 'b' },
            },
          },
        ],
      },
    });
    const node =
      useSpaceDocumentStore.getState().documents['pooled-space'].nodes[0];
    expect(node.position).toEqual({ x: 42, y: 3 });
    expect(node.data).toMatchObject({
      content: 'draft',
      label: 'remote title',
      paintKey: 'b',
    });
  });

  it('sends non-content patches through commands while content uses the content queue', async () => {
    await ensureSpaceLoaded('pooled-space');
    apiMocks.putNodeContent.mockResolvedValue({ revision: 'rev-2' });
    updateSpaceNodeData('pooled-space', 'note-1', {
      content: 'draft',
      style: { accent: 'red' },
    });
    await drainSpacePendingSaves('pooled-space');
    expect(apiMocks.executeCommands).toHaveBeenCalledOnce();
    expect(apiMocks.executeCommands.mock.calls[0][1].edits[0].commands).toEqual(
      [
        {
          type: 'MERGE_NODE_DATA',
          patches: [{ nodeId: 'note-1', patch: { style: { accent: 'red' } } }],
        },
      ],
    );
    expect(apiMocks.putNodeContent).toHaveBeenCalledOnce();
  });

  it('holds in-flight structural edits against concurrent remote SSE updates', async () => {
    let onEvent:
      | ((event: { type: string; data: Record<string, unknown> }) => void)
      | undefined;
    apiMocks.subscribe.mockImplementation(
      (_canvasId: string, handler: typeof onEvent) => {
        onEvent = handler;
        return () => {};
      },
    );
    const pendingExecute = deferred<typeof applied & { deltas: unknown[] }>();
    apiMocks.executeCommands.mockReturnValueOnce(pendingExecute.promise);

    await ensureSpaceLoaded('pooled-space');
    updateSpaceNodeData('pooled-space', 'note-1', {
      style: { accent: 'amber' },
    });

    const before =
      useSpaceDocumentStore.getState().documents['pooled-space'].nodes[0];
    onEvent?.({
      type: 'update',
      data: {
        fromVersion: 1,
        toVersion: 2,
        operationId: 'remote-op',
        deltas: [
          {
            type: 'REPLACE_NODE',
            prev: {
              ...before,
              data: { ...before.data, style: undefined },
            },
            next: {
              ...before,
              data: {
                ...before.data,
                label: 'Remote Title',
                style: { accent: 'blue' },
              },
            },
          },
        ],
      },
    });

    const afterRemote =
      useSpaceDocumentStore.getState().documents['pooled-space'].nodes[0];
    expect((afterRemote.data as { label?: string }).label).toBe('Remote Title');
    expect((afterRemote.data as { style?: { accent?: string } }).style).toEqual(
      { accent: 'amber' },
    );

    pendingExecute.resolve({
      fromVersion: 2,
      toVersion: 3,
      edits: [{ applied: true, results: [] }],
      pendingEffects: {},
      deltas: [
        {
          type: 'REPLACE_NODE',
          prev: afterRemote,
          next: {
            ...afterRemote,
            data: { ...afterRemote.data, style: { accent: 'amber' } },
          },
        },
      ],
    });
    await drainSpacePendingSaves('pooled-space');
    expect(
      useSpaceDocumentStore.getState().documents['pooled-space'].version,
    ).toBe(3);
  });

  it('reloads instead of advancing version when /execute skips unseen intermediate versions', async () => {
    await ensureSpaceLoaded('pooled-space');
    apiMocks.getCanvas.mockClear();
    apiMocks.getCanvas.mockResolvedValueOnce({
      id: 'pooled-space',
      title: 'Pooled Space',
      version: 3,
      state: {
        nodes: [
          {
            id: 'note-1',
            type: 'note',
            position: { x: 0, y: 0 },
            data: { label: 'Version 2 + 3', content: 'Initial' },
          },
        ],
        edges: [],
      },
      access: { read: true, write: true },
    });
    apiMocks.executeCommands.mockResolvedValueOnce({
      fromVersion: 2,
      toVersion: 3,
      edits: [{ applied: true, results: [] }],
      pendingEffects: {},
      deltas: [],
    });

    updateSpaceNodeData('pooled-space', 'note-1', {
      style: { accent: 'green' },
    });
    await drainSpacePendingSaves('pooled-space');
    await vi.waitFor(() => {
      expect(apiMocks.getCanvas).toHaveBeenCalledWith('pooled-space');
    });
    expect(
      useSpaceDocumentStore.getState().documents['pooled-space'].version,
    ).toBe(3);
    expect(
      (
        useSpaceDocumentStore.getState().documents['pooled-space'].nodes[0]
          .data as { label?: string }
      ).label,
    ).toBe('Version 2 + 3');
  });

  it('records loadError on failed initial load and allows a subsequent ensureSpaceLoaded call to retry', async () => {
    apiMocks.getCanvas.mockRejectedValueOnce(new Error('network timeout'));
    await ensureSpaceLoaded('pooled-space');
    const failed = useSpaceDocumentStore.getState().documents['pooled-space'];
    expect(failed.isLoading).toBe(false);
    expect(failed.loadError).toContain('network timeout');

    apiMocks.getCanvas.mockResolvedValueOnce({
      id: 'pooled-space',
      title: 'Recovered Space',
      version: 1,
      state: { nodes: [], edges: [] },
      access: { read: true, write: true },
    });
    await ensureSpaceLoaded('pooled-space');
    const recovered =
      useSpaceDocumentStore.getState().documents['pooled-space'];
    expect(recovered.loadError).toBeNull();
    expect(recovered.title).toBe('Recovered Space');
    expect(apiMocks.getCanvas).toHaveBeenCalledTimes(2);
  });

  it('holds a remotely deleted pooled node while it has unsaved text so its draft and preview survive', async () => {
    let onEvent:
      | ((event: { type: string; data: Record<string, unknown> }) => void)
      | undefined;
    apiMocks.subscribe.mockImplementation(
      (_canvasId: string, handler: typeof onEvent) => {
        onEvent = handler;
        return () => {};
      },
    );
    const pendingPut = deferred<{
      contentRevision: string;
      contentPosition: string;
    }>();
    apiMocks.putNodeContent.mockReturnValueOnce(pendingPut.promise);

    await ensureSpaceLoaded('pooled-space');
    updateSpaceNodeData('pooled-space', 'note-1', {
      content: 'Unsaved local draft',
    });

    const before =
      useSpaceDocumentStore.getState().documents['pooled-space'].nodes[0];
    onEvent?.({
      type: 'update',
      data: {
        fromVersion: 1,
        toVersion: 2,
        operationId: 'remote-delete',
        deltas: [{ type: 'DELETE_NODE', node: before }],
      },
    });

    const afterDelete =
      useSpaceDocumentStore.getState().documents['pooled-space'];
    expect(afterDelete.version).toBe(2);
    expect(afterDelete.nodes.map((n) => n.id)).toEqual(['note-1']);
    expect((afterDelete.nodes[0].data as { content?: string }).content).toBe(
      'Unsaved local draft',
    );
  });

  it('keeps reserved dimensions for an unsaved Note body retained on reload', async () => {
    const local = {
      id: 'note-1',
      type: 'note',
      position: { x: 0, y: 0 },
      data: { content: '![Local](local.png)' },
    };
    const localSize = { width: 100, height: 200 };
    const remoteSize = { width: 200, height: 100 };
    apiMocks.getCanvas.mockResolvedValueOnce({
      version: 1,
      state: { nodes: [local], edges: [] },
      access: { write: true },
      noteImageSizes: { 'pooled-space': { 'local.png': localSize } },
    });
    await ensureSpaceLoaded('pooled-space');
    const draft = `${local.data.content}\n\nUnsaved text`;
    updateSpaceNodeData('pooled-space', local.id, { content: draft });

    apiMocks.getCanvas.mockResolvedValueOnce({
      version: 2,
      state: {
        nodes: [{ ...local, data: { content: '![Remote](remote.png)' } }],
        edges: [],
      },
      access: { write: true },
      noteImageSizes: { 'pooled-space': { 'remote.png': remoteSize } },
    });
    await ensureSpaceLoaded('pooled-space', { force: true });

    const current = useSpaceDocumentStore.getState().documents['pooled-space'];
    expect(current.version).toBe(2);
    expect(current.nodes[0].data.content).toBe(draft);
    expect(getNoteImageSizes('pooled-space')).toEqual({
      'pooled-space': { 'local.png': localSize, 'remote.png': remoteSize },
    });
  });

  it('rejects a forced reload snapshot older than the live streamed document version', async () => {
    let onEvent:
      | ((event: { type: string; data: Record<string, unknown> }) => void)
      | undefined;
    apiMocks.subscribe.mockImplementation(
      (_canvasId: string, handler: typeof onEvent) => {
        onEvent = handler;
        return () => {};
      },
    );

    const noteImageSizes = {
      'pooled-space': { 'figure.png': { width: 100, height: 200 } },
    };
    apiMocks.getCanvas.mockResolvedValueOnce({
      version: 1,
      noteImageSizes,
      state: {
        nodes: [
          {
            id: 'note-1',
            type: 'note',
            position: { x: 0, y: 0 },
            data: { content: '![Figure](figure.png)' },
          },
        ],
        edges: [],
      },
    });
    await ensureSpaceLoaded('pooled-space');
    const staleReload = deferred<{
      id: string;
      title: string;
      version: number;
      state: { nodes: unknown[]; edges: unknown[] };
      access: { read: boolean; write: boolean };
    }>();
    apiMocks.getCanvas.mockReturnValueOnce(staleReload.promise);

    const reloadPromise = ensureSpaceLoaded('pooled-space', { force: true });

    const before =
      useSpaceDocumentStore.getState().documents['pooled-space'].nodes[0];
    onEvent?.({
      type: 'update',
      data: {
        fromVersion: 1,
        toVersion: 2,
        operationId: 'remote-v2',
        deltas: [
          {
            type: 'REPLACE_NODE',
            prev: before,
            next: {
              ...before,
              data: { ...before.data, label: 'Streamed v2' },
            },
          },
        ],
      },
    });

    staleReload.resolve({
      id: 'pooled-space',
      title: 'Stale v1',
      version: 1,
      state: { nodes: [], edges: [] },
      access: { read: true, write: true },
    });
    await reloadPromise;

    const current = useSpaceDocumentStore.getState().documents['pooled-space'];
    expect(current.version).toBe(2);
    expect(getNoteImageSizes('pooled-space')).toEqual(noteImageSizes);
    expect(current.nodes).toHaveLength(1);
    expect((current.nodes[0].data as { label?: string }).label).toBe(
      'Streamed v2',
    );
  });

  it('does not adopt old Workspace content into an identical Space/node address after reset', async () => {
    await ensureSpaceLoaded('pooled-space');
    const pending = deferred<unknown>();
    apiMocks.getNodeContent.mockReturnValueOnce(pending.promise);
    const adoption = adoptSpaceRemoteNodeContent('pooled-space', ['note-1']);
    expect(apiMocks.getNodeContent).toHaveBeenCalledOnce();

    useWorkspaceStore.setState({ workspaceId: 'copied-workspace' });
    await ensureSpaceLoaded('pooled-space');
    const current = useSpaceDocumentStore.getState().documents['pooled-space'];
    pending.resolve({
      rev: 'old-workspace-rev',
      content: 'Old Workspace body',
      label: 'Old Workspace label',
    });
    await adoption;
    expect(useSpaceDocumentStore.getState().documents['pooled-space']).toBe(
      current,
    );
    expect(current.nodes[0].data.content).toBe('initial');
  });

  it('does not apply an old content catch-up result after Workspace replacement', async () => {
    await ensureSpaceLoaded('pooled-space');
    useSpaceDocumentStore.setState((state) => ({
      documents: {
        ...state.documents,
        'pooled-space': {
          ...state.documents['pooled-space'],
          contentPosition: { epoch: 'same', seq: 1 },
        },
      },
    }));
    const pending = deferred<unknown>();
    apiMocks.getContentChanges.mockReturnValueOnce(pending.promise);
    const handler = apiMocks.subscribe.mock.calls[0][1];
    handler({ type: 'snapshot', data: { version: 1 } });
    expect(apiMocks.getContentChanges).toHaveBeenCalledOnce();

    useWorkspaceStore.setState({ workspaceId: 'copied-workspace' });
    await ensureSpaceLoaded('pooled-space');
    const current = useSpaceDocumentStore.getState().documents['pooled-space'];
    pending.resolve({
      changedNodeIds: ['note-1'],
      position: { epoch: 'old', seq: 5 },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(apiMocks.getNodeContent).not.toHaveBeenCalled();
    expect(useSpaceDocumentStore.getState().documents['pooled-space']).toBe(
      current,
    );
  });

  it('shares a subscription between consumers and closes it only after the last release', async () => {
    useSpaceDocumentStore.getState().resetAll();
    const unsubscribe = vi.fn();
    apiMocks.subscribe.mockReturnValue(unsubscribe);
    const releaseTopics = retainSpaceDocument('pooled-space');
    const releasePreview = retainSpaceDocument('pooled-space');
    await ensureSpaceLoaded('pooled-space');
    expect(apiMocks.subscribe).toHaveBeenCalledOnce();
    releaseTopics();
    expect(unsubscribe).not.toHaveBeenCalled();
    releasePreview();
    releasePreview();
    expect(unsubscribe).toHaveBeenCalledOnce();

    await ensureSpaceLoaded('unobserved-space');
    expect(apiMocks.subscribe).toHaveBeenCalledOnce();
    const release = retainSpaceDocument('pooled-space');
    expect(apiMocks.subscribe).toHaveBeenCalledTimes(2);
    release();
  });

  it('caps pooled streams, refreshes overflow, and promotes an overflow Space when a slot is freed', async () => {
    vi.useFakeTimers();
    useSpaceDocumentStore.getState().resetAll();
    let active = 0;
    let peak = 0;
    apiMocks.subscribe.mockImplementation(() => {
      active += 1;
      peak = Math.max(peak, active);
      return () => {
        active -= 1;
      };
    });
    const releases = [];
    for (let index = 0; index < 5; index += 1) {
      const id = `space-${index}`;
      releases.push(retainSpaceDocument(id));
      await ensureSpaceLoaded(id);
    }
    expect(active).toBe(2);
    const beforeRefresh = useSpaceDocumentStore.getState().documents['space-2'];
    apiMocks.getCanvas.mockClear();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(apiMocks.getCanvas.mock.calls.map(([id]) => id)).toEqual([
      'space-2',
      'space-3',
      'space-4',
    ]);
    expect(useSpaceDocumentStore.getState().documents['space-2']).toBe(
      beforeRefresh,
    );

    releases[0]();
    expect(active).toBe(2);
    expect(apiMocks.subscribe.mock.calls.at(-1)?.[0]).toBe('space-2');
    expect(peak).toBe(2);
    for (const release of releases) release();
    expect(active).toBe(0);
    apiMocks.getCanvas.mockClear();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(apiMocks.getCanvas).not.toHaveBeenCalled();
  });
});
