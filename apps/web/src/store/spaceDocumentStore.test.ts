// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import useCanvasStore from '@/store/canvasStore';
import { useDataPreviewDraftStore } from '@/store/dataPreviewDraftStore';
import {
  discardPooledSpaceSaves,
  drainPooledSpaceSaves,
  drainSpacePendingSaves,
  ensureSpaceLoaded,
  hasUnsavedPooledSpaceEdits,
  saveSpaceForSubmission,
  updateSpaceNodeData,
  useSpaceDocumentStore,
} from '@/store/spaceDocumentStore';

import type * as CanvasApi from '@/api/canvas';

const apiMocks = vi.hoisted(() => ({
  getCanvas: vi.fn(),
  executeCommands: vi.fn(),
  putNodeContent: vi.fn(),
  getNodeContent: vi.fn(),
}));

vi.mock('@/api/canvas', async (importActual) => ({
  ...(await importActual<typeof CanvasApi>()),
  getCanvas: apiMocks.getCanvas,
  putNodeContent: apiMocks.putNodeContent,
  getNodeContent: apiMocks.getNodeContent,
}));
vi.mock('@/store/canvasSyncSubscription', () => ({
  subscribeCanvasSync: () => () => {},
}));

describe('spaceDocumentStore pooled save draining and discard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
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
  });

  afterEach(() => {
    useSpaceDocumentStore.getState().resetAll();
    useDataPreviewDraftStore.setState({ sessions: {} });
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
});
