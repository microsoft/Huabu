// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { beforeEach, describe, expect, it, vi } from 'vitest';

import useCanvasStore from './canvasStore';
import { usePanelStore } from './panelStore';
import {
  closeActivePreviewNode,
  openPreviewNode,
  openPreviewUrl,
  openSpaceConversation,
} from './previewWorkspace/actions';
import { createEmptyWorkspace } from './previewWorkspace/model';
import { readWorkspaceCollapsed } from './previewWorkspace/persistence';
import { usePreviewWorkspaceStore } from './previewWorkspace/store';
import { useRemoteConversationOwnerStore } from './remoteConversationOwner';

import type * as CanvasApiModule from '../api';
import type * as NodeContentQueueModule from './canvasStore/save/nodeContentQueue';

// Leaving an editor is said on the node's content save; what is asserted
// here is which nodes it is said for.
const { schedule } = vi.hoisted(() => ({ schedule: vi.fn() }));
vi.mock('./canvasStore/save/nodeContentQueue', async (importOriginal) => {
  const actual = await importOriginal<typeof NodeContentQueueModule>();
  return {
    ...actual,
    createNodeContentQueue: (
      ...args: Parameters<typeof actual.createNodeContentQueue>
    ) => ({
      ...actual.createNodeContentQueue(...args),
      markEditingEnded: schedule,
    }),
  };
});

// A deletion is sent to the server; no answer is needed for what is asserted.
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof CanvasApiModule>()),
  postCanvasExecute: vi.fn(() => new Promise(() => {})),
}));

const preview = () => usePreviewWorkspaceStore.getState();
const node = (id: string, type = 'note') => ({
  id,
  type,
  position: { x: 0, y: 0 },
  data: { content: '# Updated title', label: 'Old title' },
});
const scheduledIds = () => schedule.mock.calls.map(([, nodeId]) => nodeId);

beforeEach(() => {
  useCanvasStore.getState()._setStateRaw({
    canvasId: '',
    nodes: [],
    edges: [],
  });
  usePreviewWorkspaceStore.setState({
    canvasId: 'parent',
    workspace: createEmptyWorkspace(),
    nodeFocusRequest: null,
    chatOpenRequest: null,
    readIntentByTab: {},
  });
  usePanelStore.setState({ isRightCollapsed: false });
  useCanvasStore.getState()._setStateRaw({
    canvasId: 'parent',
    nodes: [
      node('note'),
      node('other'),
      node('text', 'text'),
      node('pdf', 'pdf'),
    ],
  });
  schedule.mockClear();
});

it('records the panel choice with the Space layout as soon as it is made', () => {
  usePanelStore.getState().setRightCollapsed(true);
  expect(readWorkspaceCollapsed('parent')).toBe(true);
  usePanelStore.getState().requestOpenRightPanel();
  expect(readWorkspaceCollapsed('parent')).toBe(false);
});

it("closes an Agent node's tab when this page deletes the node", () => {
  useCanvasStore.getState()._setStateRaw({
    nodes: [
      ...useCanvasStore.getState().nodes,
      { ...node('node-agent', 'question'), data: { threadId: 'thread' } },
    ],
  });
  // The conversation is known, so a deletion from elsewhere would keep it.
  useRemoteConversationOwnerStore.setState({
    entries: {
      known: {
        lastKnownOwner: {
          canvasId: 'parent',
          nodeId: 'node-agent',
          threadId: 'thread',
          spaceTitle: 'Parent',
          source: {
            hasAuthoredContent: true,
            agentBinding: { kind: 'internal' },
          },
        },
      },
    },
  });
  openPreviewNode('node-agent', { transient: false });
  const noteTab = openPreviewNode('note', { transient: false });

  useCanvasStore
    .getState()
    .dispatchUiIntent({ type: 'DELETE_NODES', nodeIds: ['node-agent'] });

  expect(Object.keys(preview().workspace.tabs)).toEqual([noteTab]);
});

describe('preview editor departure', () => {
  it('settles a Note once when a Space conversation opens, retaining the Note tab', () => {
    const noteTab = openPreviewNode('note', { transient: false });
    const chatTab = openSpaceConversation('child', 'agent', 'thread');
    expect(scheduledIds()).toEqual(['note']);
    expect(preview().workspace.tabs[noteTab].target).toMatchObject({
      nodeId: 'note',
    });
    expect(preview().workspace.groups[0].activeTabId).toBe(chatTab);
  });

  it('settles only the destination editor when reusing a conversation in another group', () => {
    const conversation = openSpaceConversation('child', 'agent', 'thread');
    const noteTab = openPreviewNode('note', { transient: false });
    preview().splitGroup();
    const otherTab = openPreviewNode('other', { transient: false });
    schedule.mockClear();

    expect(openSpaceConversation('child', 'agent', 'thread')).toBe(
      conversation,
    );
    expect(scheduledIds()).toEqual(['note']);
    expect(preview().workspace.tabs[noteTab]).toBeDefined();
    expect(
      preview().workspace.groups.some(
        (group) => group.activeTabId === otherTab,
      ),
    ).toBe(true);
  });

  it.each(['note', 'text'])(
    'settles %s on direct activation and active close, not inactive close',
    (id) => {
      const first = openPreviewNode(id, { transient: false });
      const second = openPreviewNode('other', { transient: false });
      expect(scheduledIds()).toEqual([id]);
      schedule.mockClear();
      preview().activateTab(first);
      expect(scheduledIds()).toEqual(['other']);
      schedule.mockClear();
      preview().closeTab(second);
      expect(schedule).not.toHaveBeenCalled();
      closeActivePreviewNode();
      expect(scheduledIds()).toEqual([id]);
    },
  );

  it('settles transient replacement and URL navigation through the same boundary', () => {
    const transient = openPreviewNode('note');
    expect(openPreviewNode('other')).toBe(transient);
    expect(scheduledIds()).toEqual(['note']);
    schedule.mockClear();
    openPreviewUrl('https://example.com', 'other');
    expect(scheduledIds()).toEqual(['other']);
  });

  it('settles both active split editors on collapse, but not repeated collapse or reopening', () => {
    openPreviewNode('note', { transient: false });
    preview().splitGroup();
    openPreviewNode('other', { transient: false });
    schedule.mockClear();
    usePanelStore.getState().setRightCollapsed(true);
    expect(scheduledIds()).toEqual(['note', 'other']);
    schedule.mockClear();
    usePanelStore.getState().setRightCollapsed(true);
    usePanelStore.getState().requestOpenRightPanel();
    expect(schedule).not.toHaveBeenCalled();
  });

  it('does not settle still-visible editors on group focus, reordering, or unrelated state changes', () => {
    const first = openPreviewNode('note', { transient: false });
    const firstGroup = preview().workspace.activeGroupId;
    preview().splitGroup();
    openPreviewNode('other', { transient: false });
    schedule.mockClear();
    preview().setActiveGroup(firstGroup);
    preview().activateTab(first);
    preview().moveTab(first, { groupId: firstGroup, index: 0 });
    preview().setSplitRatio(0.6);
    preview().requestNodeFocus(first);
    usePanelStore.getState().setRightWidthPx(500);
    expect(schedule).not.toHaveBeenCalled();
  });

  it('settles each editor when a cross-group move and activation make it inactive', () => {
    const first = openPreviewNode('note', { transient: false });
    preview().splitGroup();
    const destination = preview().workspace.activeGroupId;
    openPreviewNode('other', { transient: false });
    schedule.mockClear();
    preview().moveTab(first, { groupId: destination });
    expect(scheduledIds()).toEqual(['note']);
    preview().activateTab(first);
    expect(scheduledIds()).toEqual(['note', 'other']);
  });

  it.each(['merge', 'close-group'])(
    'settles editors leaving during %s',
    (operation) => {
      const first = openPreviewNode('note', { transient: false });
      preview().splitGroup();
      openPreviewNode('other', { transient: false });
      schedule.mockClear();
      if (operation === 'merge') {
        preview().mergeGroups();
        expect(scheduledIds()).toEqual(['other']);
      } else {
        preview().closeTabs(first, 'group');
        expect(scheduledIds()).toEqual(['note']);
      }
    },
  );

  it('ignores read-only nodes and never settles a same-ID node in a different Space', () => {
    openPreviewNode('pdf', { transient: false });
    openSpaceConversation('child', 'agent', 'thread');
    expect(schedule).not.toHaveBeenCalled();
    openPreviewNode('note', { transient: false });
    useCanvasStore.getState()._setStateRaw({ canvasId: 'different' });
    openSpaceConversation('child', 'agent', 'thread');
    expect(schedule).not.toHaveBeenCalled();
  });

  it.each(['validate', 'move'] as const)(
    'settles a final active editor once, collapses the right panel, and persists collapsed state on %s',
    (mode) => {
      const tab = openPreviewNode('note', { transient: false });
      preview().requestNodeFocus(tab);
      schedule.mockClear();

      if (mode === 'validate') {
        preview().validate(new Set(['other', 'pdf']));
      } else {
        preview().closeRemovedNodeTabs('parent', ['note']);
      }

      expect(scheduledIds()).toEqual(['note']);
      expect(preview().nodeFocusRequest).toBeNull();
      expect(usePanelStore.getState().isRightCollapsed).toBe(true);
      expect(readWorkspaceCollapsed('parent')).toBe(true);
    },
  );
});
