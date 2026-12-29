// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { beforeEach, describe, expect, it } from 'vitest';

import { lastFilesDevice, usePanelStore } from './panelStore';

describe('Files browsing history', () => {
  beforeEach(() => {
    usePanelStore.setState(usePanelStore.getInitialState());
    localStorage.removeItem('huabu-panel');
  });

  it('restores isolated global Workspace and legacy Space paths without persisting a target owner', async () => {
    const { openFiles } = usePanelStore.getState();
    openFiles({ canvasId: 'space', agentletId: 'device', path: '/space' });
    openFiles({
      workspaceId: 'work-a',
      agentletId: 'device',
      path: '/global',
      ownerCanvasId: 'conversation-space',
    });
    openFiles({
      workspaceId: 'work-b',
      agentletId: 'device',
      path: '/other',
    });
    expect(usePanelStore.getState()).toMatchObject({
      leftMode: 'files',
      isLeftCollapsed: false,
    });
    const saved = localStorage.getItem('huabu-panel');
    if (!saved) throw new Error('Expected saved Files history');
    usePanelStore.setState(usePanelStore.getInitialState());
    localStorage.setItem('huabu-panel', saved);
    await usePanelStore.persist.rehydrate();

    expect(usePanelStore.getState().filesLastPaths).toEqual({
      'space\ndevice': '/space',
      'studio:work-a\ndevice': '/global',
      'studio:work-b\ndevice': '/other',
    });
    expect(usePanelStore.getState().filesLocation).toBeNull();
    expect(saved).not.toContain('conversation-space');
  });

  it('refreshes device recency and evicts the oldest path across all scopes at 100 entries', () => {
    const { openFiles } = usePanelStore.getState();
    for (let index = 0; index < 100; index++)
      openFiles({
        workspaceId: 'work',
        agentletId: `device-${index}`,
        path: `/${index}`,
      });
    openFiles({
      workspaceId: 'work',
      agentletId: 'device-0',
      path: '/updated',
    });
    openFiles({ canvasId: 'space', agentletId: 'new', path: '/new' });

    const paths = usePanelStore.getState().filesLastPaths;
    expect(Object.keys(paths)).toHaveLength(100);
    expect(paths['studio:work\ndevice-1']).toBeUndefined();
    expect(paths['studio:work\ndevice-0']).toBe('/updated');
    expect(lastFilesDevice({ workspaceId: 'work' }, paths)).toBe('device-0');
    expect(lastFilesDevice({ canvasId: 'space' }, paths)).toBe('new');
  });
});

describe('panel store width persistence', () => {
  beforeEach(() => {
    usePanelStore.setState(usePanelStore.getInitialState());
    localStorage.removeItem('huabu-panel');
  });

  it('restores the preferred width from localStorage', async () => {
    usePanelStore.getState().setRightWidthPx(720);
    const saved = localStorage.getItem('huabu-panel');
    if (saved === null) throw new Error('Expected saved panel preferences');
    expect(JSON.parse(saved).state).toEqual({
      filesLastPaths: {},
      isRightCollapsed: true,
      rightWidthPx: 720,
    });

    usePanelStore.setState(usePanelStore.getInitialState());
    localStorage.setItem('huabu-panel', saved);
    await usePanelStore.persist.rehydrate();

    expect(usePanelStore.getState().rightWidthPx).toBe(720);
  });

  it('keeps the default width for older saved preferences', async () => {
    localStorage.setItem(
      'huabu-panel',
      JSON.stringify({ state: { isRightCollapsed: false }, version: 0 }),
    );
    await usePanelStore.persist.rehydrate();

    expect(usePanelStore.getState()).toMatchObject({
      isRightCollapsed: false,
      rightWidthPx: 420,
    });
  });
});

describe('panel store opening', () => {
  beforeEach(() => {
    usePanelStore.setState({
      isRightCollapsed: true,
    });
  });

  it('opens the panel on an explicit request', () => {
    usePanelStore.getState().requestOpenRightPanel();

    expect(usePanelStore.getState()).toMatchObject({
      isRightCollapsed: false,
    });
  });

  it('collapses an opened panel on toggle', () => {
    usePanelStore.getState().requestOpenRightPanel();
    usePanelStore.getState().toggleRightPanel();

    expect(usePanelStore.getState()).toMatchObject({
      isRightCollapsed: true,
    });
  });
});

describe('panel store preview fullscreen', () => {
  beforeEach(() => {
    usePanelStore.setState({
      isRightCollapsed: true,
      isPreviewFullscreen: false,
    });
  });

  it('opens Preview when entering fullscreen', () => {
    usePanelStore.getState().setPreviewFullscreen(true);

    expect(usePanelStore.getState()).toMatchObject({
      isRightCollapsed: false,
      isPreviewFullscreen: true,
    });
  });

  it('exits fullscreen when Preview collapses', () => {
    usePanelStore.getState().setPreviewFullscreen(true);
    usePanelStore.getState().toggleRightPanel();

    expect(usePanelStore.getState()).toMatchObject({
      isRightCollapsed: true,
      isPreviewFullscreen: false,
    });
  });
});

describe('panel store canvas search focus', () => {
  beforeEach(() => {
    usePanelStore.setState({
      isLeftCollapsed: true,
      focusCanvasSearchRequest: null,
    });
  });

  it('expands the Layers panel on an explicit search focus request', () => {
    usePanelStore.getState().requestFocusCanvasSearch();

    expect(usePanelStore.getState()).toMatchObject({
      isLeftCollapsed: false,
      focusCanvasSearchRequest: 1,
    });
  });

  it('allows manual collapse without replaying the focus request', () => {
    usePanelStore.getState().requestFocusCanvasSearch();
    usePanelStore.getState().setLeftCollapsed(true);

    expect(usePanelStore.getState()).toMatchObject({
      isLeftCollapsed: true,
      focusCanvasSearchRequest: 1,
    });
  });

  it('advances the nonce for repeated focus requests', () => {
    usePanelStore.getState().requestFocusCanvasSearch();
    const first = usePanelStore.getState().focusCanvasSearchRequest;
    usePanelStore.getState().requestFocusCanvasSearch();

    expect(usePanelStore.getState().focusCanvasSearchRequest).toBeGreaterThan(
      first ?? 0,
    );
  });

  it('does not request search focus on manual panel expansion', () => {
    usePanelStore.getState().setLeftCollapsed(false);

    expect(usePanelStore.getState().focusCanvasSearchRequest).toBeNull();
  });
});

describe('panel store focus requests', () => {
  beforeEach(() => {
    usePanelStore.setState({ focusChatInputRequest: null });
  });

  it('names the thread whose composer should take focus', () => {
    usePanelStore.getState().requestFocusChatInput('thread-a');

    expect(usePanelStore.getState().focusChatInputRequest).toMatchObject({
      threadId: 'thread-a',
    });
  });

  it('advances the nonce so a repeat request re-fires focus', () => {
    usePanelStore.getState().requestFocusChatInput('thread-a');
    const first = usePanelStore.getState().focusChatInputRequest;

    usePanelStore.getState().requestFocusChatInput('thread-a');
    const second = usePanelStore.getState().focusChatInputRequest;

    expect(second?.nonce).toBeGreaterThan(first?.nonce ?? 0);
  });

  it('retargets rather than queueing when another thread asks', () => {
    usePanelStore.getState().requestFocusChatInput('thread-a');
    usePanelStore.getState().requestFocusChatInput('thread-b');

    // Only the latest request stands, so a composer that never got focus
    // cannot claim it later out of turn.
    expect(usePanelStore.getState().focusChatInputRequest).toMatchObject({
      threadId: 'thread-b',
    });
  });
});
