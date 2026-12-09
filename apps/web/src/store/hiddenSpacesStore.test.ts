// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { beforeEach, describe, expect, it } from 'vitest';

import { useHiddenSpacesStore } from './hiddenSpacesStore';

describe('hiddenSpacesStore', () => {
  beforeEach(() => {
    window.localStorage.clear();
    useHiddenSpacesStore.setState({
      workspaceScope: 'global',
      hiddenCanvasIds: [],
      showHiddenSpaces: false,
    });
  });

  it('persists hidden Spaces per Workspace and resets showHiddenSpaces on Workspace switch', () => {
    useHiddenSpacesStore.getState().syncWorkspace('ws-1');
    useHiddenSpacesStore.getState().hideSpace('canvas-a');
    useHiddenSpacesStore.getState().toggleHiddenSpace('canvas-b');
    useHiddenSpacesStore.getState().setShowHiddenSpaces(true);

    expect(useHiddenSpacesStore.getState().hiddenCanvasIds).toEqual([
      'canvas-a',
      'canvas-b',
    ]);
    expect(useHiddenSpacesStore.getState().showHiddenSpaces).toBe(true);
    expect(
      JSON.parse(
        window.localStorage.getItem('huabu.hiddenSpaces.ws-1') ?? '[]',
      ),
    ).toEqual(['canvas-a', 'canvas-b']);

    useHiddenSpacesStore.getState().syncWorkspace('ws-2');
    expect(useHiddenSpacesStore.getState().hiddenCanvasIds).toEqual([]);
    expect(useHiddenSpacesStore.getState().showHiddenSpaces).toBe(false);

    useHiddenSpacesStore.getState().hideSpace('canvas-c');
    useHiddenSpacesStore.getState().syncWorkspace('ws-1');
    expect(useHiddenSpacesStore.getState().hiddenCanvasIds).toEqual([
      'canvas-a',
      'canvas-b',
    ]);

    useHiddenSpacesStore.getState().unhideSpace('canvas-a');
    expect(useHiddenSpacesStore.getState().hiddenCanvasIds).toEqual([
      'canvas-b',
    ]);
  });
});
