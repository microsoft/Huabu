// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import {
  activateTab,
  activeTabOfGroup,
  closeMovedNodeTabs,
  closeTab,
  closeTabs,
  closeEmptyGroup,
  conversationInOtherGroup,
  createEmptyWorkspace,
  findTabByTarget,
  groupOfTab,
  isSamePreviewTarget,
  normalizePreviewTarget,
  mergeGroups,
  moveTab,
  openTarget,
  promoteTab,
  replaceTabTarget,
  setActiveGroup,
  setSplitRatio,
  splitGroup,
  validateWorkspace,
  type CanvasPreviewWorkspace,
  type PreviewTarget,
} from './model';

const CANVAS = 'canvas-1';

function node(nodeId: string, canvasId = CANVAS): PreviewTarget {
  return { kind: 'node', canvasId, nodeId };
}

function chat(threadId: string, canvasId = CANVAS): PreviewTarget {
  return { kind: 'chat', canvasId, threadId };
}

/** Deterministic ids so assertions can name tabs and groups directly. */
function open(
  workspace: CanvasPreviewWorkspace,
  target: PreviewTarget,
  tabId: string,
  options?: Parameters<typeof openTarget>[2],
  groupId = `g-${tabId}`,
) {
  return openTarget(workspace, target, options, { tabId, groupId });
}

function emptyWorkspace() {
  return createEmptyWorkspace('g1');
}

describe('empty groups', () => {
  it.each(['g1', 'g2'])(
    'closes empty %s without changing the surviving group or tabs',
    (emptyId) => {
      let ws = splitGroup(emptyWorkspace(), 'g2');
      const survivingId = emptyId === 'g1' ? 'g2' : 'g1';
      ws = open(ws, node('a'), 'a', { groupId: survivingId }).workspace;
      ws = setSplitRatio(setActiveGroup(ws, emptyId), 0.7);
      const surviving = ws.groups.find((group) => group.id === survivingId);
      const closed = closeEmptyGroup(ws, emptyId);
      expect(closed.groups).toEqual([surviving]);
      expect(closed.groups[0]).toBe(surviving);
      expect(closed.tabs).toBe(ws.tabs);
      expect(closed.activeGroupId).toBe(survivingId);
      expect(closed.splitRatio).toBe(0.5);
    },
  );

  it('can close one of two empty groups but never the sole group or a nonempty group', () => {
    const empty = emptyWorkspace();
    expect(closeEmptyGroup(empty, 'g1')).toBe(empty);
    const split = splitGroup(empty, 'g2');
    const closed = closeEmptyGroup(split, 'g1');
    expect(closed.groups).toEqual([
      { id: 'g2', tabIds: [], activeTabId: null },
    ]);
    expect(closeEmptyGroup(closed, 'g2')).toBe(closed);
    const opened = open(split, node('a'), 'a').workspace;
    expect(closeEmptyGroup(opened, 'g2')).toBe(opened);
    expect(closeEmptyGroup(opened, 'missing')).toBe(opened);
  });

  it.each([0, 1, 3])(
    'splits with %i tabs without redistributing them',
    (count) => {
      let ws = emptyWorkspace();
      for (let index = 0; index < count; index++) {
        ws = open(ws, node(`n${index}`), `t${index}`).workspace;
      }
      const split = splitGroup(ws, 'g2');
      expect(split.groups).toEqual([
        ws.groups[0],
        { id: 'g2', tabIds: [], activeTabId: null },
      ]);
      expect(split.tabs).toBe(ws.tabs);
      expect(split.activeGroupId).toBe('g2');
      expect(splitGroup(split)).toBe(split);
      expect(
        validateWorkspace(
          split,
          CANVAS,
          new Set(Array.from({ length: count }, (_, index) => `n${index}`)),
        ),
      ).toEqual(split);
    },
  );

  it('opens new nodes in the active empty group and reveals existing nodes in place', () => {
    const first = open(emptyWorkspace(), node('a'), 'a', {
      transient: true,
    }).workspace;
    const split = splitGroup(first, 'g2');
    const second = open(split, node('b'), 'b', { transient: true }).workspace;
    expect(second.groups[0].tabIds).toEqual(['a']);
    expect(second.groups[1].tabIds).toEqual(['b']);
    const reopened = open(second, node('a'), 'unused', { transient: true });
    expect(reopened.tabId).toBe('a');
    expect(reopened.workspace.activeGroupId).toBe('g1');
    expect(reopened.workspace.groups).toEqual(second.groups);
    expect(Object.keys(reopened.workspace.tabs)).toEqual(['a', 'b']);
    const replaced = open(reopened.workspace, node('c'), 'unused', {
      transient: true,
    }).workspace;
    expect(replaced.tabs.a.target).toEqual(node('c'));
    expect(replaced.tabs.b.target).toEqual(node('b'));
  });

  it('keeps an intentional empty group when closing a non-final tab in its neighbor', () => {
    let ws = open(emptyWorkspace(), node('a'), 'a').workspace;
    ws = open(ws, node('b'), 'b').workspace;
    ws = splitGroup(ws, 'g2');
    const closed = closeTab(ws, 'b');
    expect(closed.groups).toHaveLength(2);
    expect(closed.groups[1].tabIds).toEqual([]);
    const emptied = closeTab(closed, 'a');
    expect(emptied.groups).toEqual([
      { id: 'g2', tabIds: [], activeTabId: null },
    ]);
    expect(emptied.activeGroupId).toBe('g2');
  });
});

describe('URL targets', () => {
  const url = (value = 'https://example.com/'): PreviewTarget => ({
    kind: 'url',
    canvasId: CANVAS,
    url: value,
  });

  it('uses canonical URL plus Canvas identity without conflating paths or fragments', () => {
    expect(isSamePreviewTarget(url(), url())).toBe(true);
    expect(isSamePreviewTarget(url(' HTTPS://EXAMPLE.COM:443 '), url())).toBe(
      true,
    );
    expect(isSamePreviewTarget(url(), url('HTTPS://EXAMPLE.COM:443'))).toBe(
      true,
    );
    expect(isSamePreviewTarget(url(), url('https://example.com/other'))).toBe(
      false,
    );
    expect(
      isSamePreviewTarget(url(), url('https://example.com/#section')),
    ).toBe(false);
    expect(isSamePreviewTarget(url(), { ...url(), canvasId: 'other' })).toBe(
      false,
    );
    expect(isSamePreviewTarget(url(), chat('https://example.com/'))).toBe(
      false,
    );
  });

  it.each([
    'javascript:alert(1)',
    'data:text/html,hi',
    '/relative',
    '',
    'broken',
  ])('does not equate identical unsafe URL inputs: %s', (value) => {
    expect(isSamePreviewTarget(url(value), url(value))).toBe(false);
  });

  it('finds canonical tabs from equivalent raw URLs and canonicalizes replacements', () => {
    let ws = open(emptyWorkspace(), url(), 'url').workspace;
    expect(findTabByTarget(ws, url(' HTTPS://EXAMPLE.COM:443 '))?.id).toBe(
      'url',
    );
    ws = replaceTabTarget(ws, 'url', url(' HTTPS://OTHER.COM:443 '));
    expect(ws.tabs.url.target).toEqual(url('https://other.com/'));
    expect(findTabByTarget(ws, url('https://OTHER.com'))?.id).toBe('url');
  });

  it('supports side opening, cross-group dedupe, moving, merging, validation and close', () => {
    let ws = open(emptyWorkspace(), node('note'), 'note').workspace;
    ws = open(ws, chat('thread'), 'chat').workspace;
    ws = open(ws, url(), 'url', { openToSide: true }, 'g2').workspace;
    const again = open(ws, url('https://EXAMPLE.com:443'), 'duplicate', {
      groupId: 'g1',
    });
    expect(again.tabId).toBe('url');
    expect(again.workspace.activeGroupId).toBe('g2');
    expect(Object.keys(again.workspace.tabs)).toHaveLength(3);
    expect(
      conversationInOtherGroup(ws, node('note'), () => {
        throw new Error('URL treated as node');
      }),
    ).toBeNull();
    ws = validateWorkspace(again.workspace, CANVAS, new Set());
    expect(Object.keys(ws.tabs)).toEqual(['chat', 'url']);
    ws = moveTab(ws, 'url', { groupId: 'g1', index: 0 });
    expect(ws.groups).toHaveLength(2);
    expect(ws.groups[1].tabIds).toEqual([]);
    expect(ws.groups[0].tabIds).toEqual(['url', 'chat']);
    ws = open(ws, url('https://other.com'), 'other', {
      openToSide: true,
    }).workspace;
    ws = mergeGroups(ws);
    expect(ws.groups[0].tabIds).toEqual(['url', 'chat', 'other']);
    ws = closeTab(activateTab(ws, 'url'), 'url');
    expect(ws.groups[0].activeTabId).toBe('chat');
    expect(ws.tabs.chat.target).toEqual(chat('thread'));
  });

  it('rejects unsafe targets before open or replacement mutates topology', () => {
    const ws = open(emptyWorkspace(), node('note'), 'note').workspace;
    expect(
      openTarget(ws, url('javascript:alert(1)'), { openToSide: true }),
    ).toEqual({ workspace: ws, tabId: '' });
    expect(replaceTabTarget(ws, 'note', url('/relative'))).toBe(ws);
  });
});

describe('conversationInOtherGroup', () => {
  it('returns the unbound Chat visible beside the source node', () => {
    const source = open(emptyWorkspace(), node('pdf'), 'pdf').workspace;
    const workspace = open(source, chat('thread-chat'), 'chat', {
      openToSide: true,
    }).workspace;

    expect(
      conversationInOtherGroup(workspace, node('pdf'), () => undefined),
    ).toEqual({ tabId: 'chat', threadId: 'thread-chat' });
  });

  it('resolves a Question Chat visible beside the source node', () => {
    const source = open(emptyWorkspace(), node('pdf'), 'pdf').workspace;
    const workspace = open(source, node('question'), 'question', {
      openToSide: true,
    }).workspace;

    expect(
      conversationInOtherGroup(workspace, node('pdf'), (nodeId) =>
        nodeId === 'question' ? 'thread-question' : undefined,
      ),
    ).toEqual({ tabId: 'question', threadId: 'thread-question' });
  });

  it('resolves a same-Space conversation tab with a live Question owner beside a node-free device file target', () => {
    const fileTarget = {
      kind: 'file' as const,
      canvasId: CANVAS,
      agentletId: 'dev-1',
      path: '/papers/spec.pdf',
    };
    const source = open(emptyWorkspace(), fileTarget, 'file-pdf').workspace;
    const workspace = open(
      source,
      {
        kind: 'conversation',
        canvasId: CANVAS,
        nodeId: 'agent-1',
        threadId: 'thread-agent-1',
      },
      'conv',
      { openToSide: true },
    ).workspace;

    expect(
      conversationInOtherGroup(workspace, fileTarget, (nodeId) =>
        nodeId === 'agent-1' ? 'thread-agent-1' : undefined,
      ),
    ).toEqual({ tabId: 'conv', threadId: 'thread-agent-1' });
  });

  it('skips cross-Space conversations and read-only conversation transcripts whose Question owner is missing or rebound', () => {
    const source = open(emptyWorkspace(), node('pdf'), 'pdf').workspace;
    const remoteConversation = open(
      source,
      {
        kind: 'conversation',
        canvasId: 'canvas-2',
        nodeId: 'agent-remote',
        threadId: 'thread-remote',
      },
      'conv-remote',
      { openToSide: true },
    ).workspace;
    expect(
      conversationInOtherGroup(
        remoteConversation,
        node('pdf'),
        () => 'thread-remote',
      ),
    ).toBeNull();

    const sameSpaceConversation = open(
      source,
      {
        kind: 'conversation',
        canvasId: CANVAS,
        nodeId: 'agent-local',
        threadId: 'thread-local',
      },
      'conv-local',
      { openToSide: true },
    ).workspace;
    // Deleted Question owner -> read-only transcript, must fall back to Chat.
    expect(
      conversationInOtherGroup(
        sameSpaceConversation,
        node('pdf'),
        () => undefined,
      ),
    ).toBeNull();
    // Rebound Question owner -> mismatched threadId, must fall back to Chat.
    expect(
      conversationInOtherGroup(
        sameSpaceConversation,
        node('pdf'),
        () => 'thread-rebound',
      ),
    ).toBeNull();
  });

  it('returns null in a single group or when the other target is not Chat', () => {
    const single = open(emptyWorkspace(), node('pdf'), 'pdf').workspace;
    const split = open(single, node('note'), 'note', {
      openToSide: true,
    }).workspace;

    expect(
      conversationInOtherGroup(single, node('pdf'), () => undefined),
    ).toBeNull();
    expect(
      conversationInOtherGroup(split, node('pdf'), () => undefined),
    ).toBeNull();
    expect(
      conversationInOtherGroup(split, node('missing'), () => 'thread-note'),
    ).toBeNull();
  });
});

function tabIdsOf(workspace: CanvasPreviewWorkspace, groupIndex: number) {
  return workspace.groups[groupIndex].tabIds;
}

describe('isSamePreviewTarget', () => {
  it('compares node targets by canvas and node', () => {
    expect(isSamePreviewTarget(node('a'), node('a'))).toBe(true);
    expect(isSamePreviewTarget(node('a'), node('b'))).toBe(false);
    expect(isSamePreviewTarget(node('a'), node('a', 'canvas-2'))).toBe(false);
  });

  it('compares chat targets by canvas and thread', () => {
    expect(isSamePreviewTarget(chat('t1'), chat('t1'))).toBe(true);
    expect(isSamePreviewTarget(chat('t1'), chat('t2'))).toBe(false);
  });

  it('never equates a node with a chat', () => {
    expect(isSamePreviewTarget(node('a'), chat('a'))).toBe(false);
  });
});

describe('openTarget', () => {
  it('opens into the active group and focuses the new tab', () => {
    const { workspace, tabId } = open(emptyWorkspace(), node('a'), 't1');

    expect(tabId).toBe('t1');
    expect(tabIdsOf(workspace, 0)).toEqual(['t1']);
    expect(workspace.groups[0].activeTabId).toBe('t1');
    expect(workspace.activeGroupId).toBe('g1');
  });

  it('reveals an already-open target instead of duplicating it', () => {
    const first = open(emptyWorkspace(), node('a'), 't1').workspace;
    const second = open(first, node('b'), 't2').workspace;
    const again = open(second, node('a'), 't3');

    expect(again.tabId).toBe('t1');
    expect(Object.keys(again.workspace.tabs)).toHaveLength(2);
    expect(again.workspace.groups[0].activeTabId).toBe('t1');
  });

  it('creates the side group and puts the target there', () => {
    const first = open(emptyWorkspace(), node('a'), 't1').workspace;
    const { workspace, tabId } = open(first, node('b'), 't2', {
      openToSide: true,
    });

    expect(workspace.groups).toHaveLength(2);
    expect(tabIdsOf(workspace, 0)).toEqual(['t1']);
    expect(tabIdsOf(workspace, 1)).toEqual([tabId]);
    expect(workspace.activeGroupId).toBe(workspace.groups[1].id);
  });

  it('moves an existing tab to the side rather than cloning it', () => {
    const first = open(emptyWorkspace(), node('a'), 't1').workspace;
    const second = open(first, node('b'), 't2').workspace;
    const sided = open(second, node('a'), 'unused', { openToSide: true });

    expect(sided.tabId).toBe('t1');
    expect(Object.keys(sided.workspace.tabs)).toHaveLength(2);
    expect(tabIdsOf(sided.workspace, 0)).toEqual(['t2']);
    expect(tabIdsOf(sided.workspace, 1)).toEqual(['t1']);
  });

  it('reveals a target that already lives in the other group', () => {
    const first = open(emptyWorkspace(), node('a'), 't1').workspace;
    const sided = open(first, node('b'), 't2', { openToSide: true }).workspace;
    const back = setActiveGroup(sided, sided.groups[0].id);

    const again = open(back, node('b'), 'unused');

    expect(again.tabId).toBe('t2');
    expect(Object.keys(again.workspace.tabs)).toHaveLength(2);
    expect(again.workspace.activeGroupId).toBe(again.workspace.groups[1].id);
  });

  it('never grows past two groups', () => {
    const a = open(emptyWorkspace(), node('a'), 't1').workspace;
    const b = open(a, node('b'), 't2', { openToSide: true }).workspace;
    const c = open(b, node('c'), 't3', { openToSide: true }).workspace;

    expect(c.groups).toHaveLength(2);
  });
});

describe('transient tabs', () => {
  it('reuses the group inspection slot in place', () => {
    const first = open(emptyWorkspace(), node('a'), 't1', {
      transient: true,
    }).workspace;
    const second = open(first, node('b'), 'unused', { transient: true });

    expect(second.tabId).toBe('t1');
    expect(Object.keys(second.workspace.tabs)).toEqual(['t1']);
    expect(second.workspace.tabs['t1'].target).toEqual(node('b'));
    expect(tabIdsOf(second.workspace, 0)).toEqual(['t1']);
  });

  it('appends rather than reusing when the open is permanent', () => {
    const first = open(emptyWorkspace(), node('a'), 't1', {
      transient: true,
    }).workspace;
    const second = open(first, node('b'), 't2').workspace;

    expect(tabIdsOf(second, 0)).toEqual(['t1', 't2']);
    expect(second.tabs['t1'].transient).toBe(true);
    expect(second.tabs['t2'].transient).toBe(false);
  });

  it('stops being reusable once promoted', () => {
    const first = open(emptyWorkspace(), node('a'), 't1', {
      transient: true,
    }).workspace;
    const promoted = promoteTab(first, 't1');
    const second = open(promoted, node('b'), 't2', { transient: true });

    expect(second.tabId).toBe('t2');
    expect(tabIdsOf(second.workspace, 0)).toEqual(['t1', 't2']);
  });

  it('promotes the slot when its target is revisited explicitly', () => {
    const first = open(emptyWorkspace(), node('a'), 't1', {
      transient: true,
    }).workspace;
    const revisited = open(first, node('a'), 'unused').workspace;

    expect(revisited.tabs['t1'].transient).toBe(false);
  });

  it('keeps the slot transient when its target is browsed again', () => {
    const first = open(emptyWorkspace(), node('a'), 't1', {
      transient: true,
    }).workspace;
    const revisited = open(first, node('a'), 'unused', {
      transient: true,
    }).workspace;

    expect(revisited.tabs['t1'].transient).toBe(true);
  });

  it('keeps a transient tab transient when moving it to the side', () => {
    const first = open(emptyWorkspace(), node('a'), 't1', {
      transient: true,
    }).workspace;
    const second = open(first, node('b'), 't2').workspace;
    const sided = open(second, node('a'), 'unused', {
      transient: true,
      openToSide: true,
    }).workspace;

    expect(sided.tabs['t1'].transient).toBe(true);
    expect(sided.groups).toHaveLength(2);
    expect(tabIdsOf(sided, 0)).toEqual(['t2']);
    expect(tabIdsOf(sided, 1)).toEqual(['t1']);
  });

  it('keeps each group inspection slot separate', () => {
    const a = open(emptyWorkspace(), node('a'), 't1', {
      transient: true,
    }).workspace;
    const b = open(a, node('b'), 't2', {
      transient: true,
      openToSide: true,
    }).workspace;

    expect(Object.keys(b.tabs)).toHaveLength(2);
    expect(tabIdsOf(b, 0)).toEqual(['t1']);
    expect(tabIdsOf(b, 1)).toEqual(['t2']);
  });
});

describe('replaceTabTarget', () => {
  it('converts a chat tab into a node tab in place', () => {
    const first = open(emptyWorkspace(), chat('thread-1'), 't1').workspace;
    const converted = replaceTabTarget(first, 't1', node('question-1'));

    expect(converted.tabs['t1'].target).toEqual(node('question-1'));
    expect(tabIdsOf(converted, 0)).toEqual(['t1']);
    expect(converted.groups[0].activeTabId).toBe('t1');
  });

  it('refuses a conversion that would duplicate an open target', () => {
    const a = open(emptyWorkspace(), chat('thread-1'), 't1').workspace;
    const b = open(a, node('question-1'), 't2').workspace;

    expect(replaceTabTarget(b, 't1', node('question-1'))).toBe(b);
  });
});

describe('closeTab', () => {
  it('activates the nearest remaining tab in the same group', () => {
    let ws = open(emptyWorkspace(), node('a'), 't1').workspace;
    ws = open(ws, node('b'), 't2').workspace;
    ws = open(ws, node('c'), 't3').workspace;
    ws = activateTab(ws, 't2');

    const closed = closeTab(ws, 't2');
    expect(tabIdsOf(closed, 0)).toEqual(['t1', 't3']);
    expect(closed.groups[0].activeTabId).toBe('t3');
  });

  it('falls back to the previous tab when closing the last one', () => {
    let ws = open(emptyWorkspace(), node('a'), 't1').workspace;
    ws = open(ws, node('b'), 't2').workspace;

    const closed = closeTab(ws, 't2');
    expect(closed.groups[0].activeTabId).toBe('t1');
  });

  it('leaves the other group untouched when closing an inactive tab', () => {
    let ws = open(emptyWorkspace(), node('a'), 't1').workspace;
    ws = open(ws, node('b'), 't2').workspace;
    ws = activateTab(ws, 't1');

    const closed = closeTab(ws, 't2');
    expect(closed.groups[0].activeTabId).toBe('t1');
  });

  it('removes a group once its last tab closes', () => {
    const a = open(emptyWorkspace(), node('a'), 't1').workspace;
    const b = open(a, node('b'), 't2', { openToSide: true }).workspace;

    const closed = closeTab(b, 't2');
    expect(closed.groups).toHaveLength(1);
    expect(closed.activeGroupId).toBe('g1');
    expect(closed.splitRatio).toBe(0.5);
  });

  it('keeps the sole group when the workspace empties', () => {
    const ws = open(emptyWorkspace(), node('a'), 't1').workspace;

    const closed = closeTab(ws, 't1');
    expect(closed.groups).toHaveLength(1);
    expect(closed.groups[0].tabIds).toEqual([]);
    expect(closed.groups[0].activeTabId).toBeNull();
  });
});

describe('closeTabs', () => {
  it('matches ordered single closes for every scope, clicked tab and active tab', () => {
    const scopes = ['others', 'to-right', 'group'] as const;
    for (const count of [1, 2, 6]) {
      let base = emptyWorkspace();
      for (let i = 0; i < count; i++)
        base = open(base, node(String(i)), String(i)).workspace;
      for (const split of [false, true]) {
        const workspace = split ? splitGroup(base, 'g2') : base;
        const ids = workspace.groups[0].tabIds;
        for (const active of ids) {
          const ws = activateTab(workspace, active);
          for (const clicked of ids) {
            for (const scope of scopes) {
              const removed =
                scope === 'group'
                  ? ids
                  : scope === 'others'
                    ? ids.filter((id) => id !== clicked)
                    : ids.slice(ids.indexOf(clicked) + 1);
              expect(closeTabs(ws, clicked, scope)).toEqual(
                removed.reduce(closeTab, ws),
              );
            }
          }
        }
      }
    }
  });

  it('copies each tab once when closing a large group', () => {
    const ws = emptyWorkspace();
    const ids = Array.from({ length: 2000 }, (_, i) => `t${i}`);
    let reads = 0;
    for (const id of ids) {
      Object.defineProperty(ws.tabs, id, {
        enumerable: true,
        get: () => {
          reads++;
          return { id, target: node(id), transient: false, lastActiveSeq: 0 };
        },
      });
    }
    ws.groups[0] = { id: 'g1', tabIds: ids, activeTabId: ids[0] };
    const closed = closeTabs(ws, ids[0], 'group');
    expect(reads).toBe(ids.length);
    expect(closed.tabs).toEqual({});
    expect(closed.groups[0].tabIds).toEqual([]);
    expect(Object.keys(ws.tabs)).toHaveLength(ids.length);
  });

  function workspaceWithTwoGroups() {
    let ws = open(emptyWorkspace(), node('a'), 'a').workspace;
    ws = open(ws, node('b'), 'b', { transient: true }).workspace;
    ws = open(ws, chat('c'), 'c').workspace;
    return open(ws, node('d'), 'd', { openToSide: true }, 'g2').workspace;
  }

  it.each([
    ['others', ['b']],
    ['to-right', ['a', 'b']],
  ] as const)('closes %s only in the clicked tab group', (scope, expected) => {
    const ws = workspaceWithTwoGroups();
    const closed = closeTabs(ws, 'b', scope);
    expect(closed.groups[0].tabIds).toEqual(expected);
    expect(closed.groups[0].activeTabId).toBe('b');
    expect(closed.groups[1]).toBe(ws.groups[1]);
    expect(closed.activeGroupId).toBe('g2');
    expect(closed.tabs.b).toBe(ws.tabs.b);
    expect(closed.tabs.d).toBe(ws.tabs.d);
  });

  it('uses current tab order after reordering', () => {
    const ws = moveTab(workspaceWithTwoGroups(), 'a', {
      groupId: 'g1',
      index: 2,
    });
    const closed = closeTabs(ws, 'b', 'to-right');
    expect(closed.groups[0].tabIds).toEqual(['b']);
    expect(Object.keys(closed.tabs).sort()).toEqual(['b', 'd']);
  });

  it.each(['a', 'd'])(
    'removes only the group containing %s when closing that group',
    (tabId) => {
      const ws = workspaceWithTwoGroups();
      const survivor = ws.groups[tabId === 'a' ? 1 : 0];
      const closed = closeTabs(ws, tabId, 'group');
      expect(closed.groups).toEqual([survivor]);
      expect(closed.activeGroupId).toBe(survivor.id);
      expect(closed.splitRatio).toBe(0.5);
      expect(Object.keys(closed.tabs)).toEqual(survivor.tabIds);
    },
  );

  it('retains one empty group when closing all tabs in the sole group', () => {
    let ws = open(emptyWorkspace(), node('a'), 'a').workspace;
    ws = open(ws, node('b'), 'b').workspace;
    const closed = closeTabs(ws, 'a', 'group');
    expect(closed.tabs).toEqual({});
    expect(closed.groups).toEqual([
      { id: 'g1', tabIds: [], activeTabId: null },
    ]);
  });

  it('does not close an intentional empty neighbor or mutate an empty batch', () => {
    const ws = splitGroup(
      open(emptyWorkspace(), node('a'), 'a').workspace,
      'g2',
    );
    expect(closeTabs(ws, 'a', 'others')).toBe(ws);
    expect(closeTabs(ws, 'a', 'to-right')).toBe(ws);
    expect(closeTabs(ws, 'missing', 'group')).toBe(ws);
    const closed = closeTabs(ws, 'a', 'group');
    expect(closed.groups).toEqual([ws.groups[1]]);
  });
});

describe('moveTab', () => {
  it('reorders within a group', () => {
    let ws = open(emptyWorkspace(), node('a'), 't1').workspace;
    ws = open(ws, node('b'), 't2').workspace;
    ws = open(ws, node('c'), 't3').workspace;

    const moved = moveTab(ws, 't3', { groupId: 'g1', index: 0 });
    expect(tabIdsOf(moved, 0)).toEqual(['t3', 't1', 't2']);
  });

  it('moves across groups at the requested index', () => {
    let ws = open(emptyWorkspace(), node('a'), 't1').workspace;
    ws = open(ws, node('b'), 't2').workspace;
    ws = open(ws, node('c'), 't3', { openToSide: true }).workspace;
    const sideGroupId = ws.groups[1].id;

    const moved = moveTab(ws, 't2', { groupId: sideGroupId, index: 0 });
    expect(moved.groups).toHaveLength(2);
    expect(tabIdsOf(moved, 0)).toEqual(['t1']);
    expect(tabIdsOf(moved, 1)).toEqual(['t2', 't3']);
    expect(moved.groups[0].activeTabId).toBe('t1');
  });

  it('replaces the destination transient tab with the moved one', () => {
    const first = open(emptyWorkspace(), node('a'), 't1', {
      transient: true,
    }).workspace;
    const split = open(first, node('b'), 't2', {
      transient: true,
      openToSide: true,
    }).workspace;
    const sideGroupId = split.groups[1].id;

    const moved = moveTab(split, 't1', { groupId: sideGroupId });

    expect(moved.groups).toHaveLength(2);
    expect(moved.tabs['t1'].transient).toBe(true);
    expect(moved.tabs['t2']).toBeUndefined();
    expect(moved.groups[0].tabIds).toEqual([]);
    expect(moved.groups[1].tabIds).toEqual(['t1']);
  });

  it('keeps an empty source group when its last tab moves', () => {
    const a = open(emptyWorkspace(), node('a'), 't1').workspace;
    const b = open(a, node('b'), 't2', { openToSide: true }).workspace;
    const sideGroupId = b.groups[1].id;

    const moved = moveTab(b, 't1', { groupId: sideGroupId });
    expect(moved.groups).toHaveLength(2);
    expect(moved.groups[0].tabIds).toEqual([]);
    expect(moved.groups[1].tabIds).toEqual(['t2', 't1']);
  });

  it('ignores an unknown destination group', () => {
    const ws = open(emptyWorkspace(), node('a'), 't1').workspace;
    expect(moveTab(ws, 't1', { groupId: 'nope' })).toBe(ws);
  });
});

describe('mergeGroups', () => {
  it('folds the side group back into the first', () => {
    const a = open(emptyWorkspace(), node('a'), 't1').workspace;
    const b = open(a, node('b'), 't2', { openToSide: true }).workspace;

    const merged = mergeGroups(b);
    expect(merged.groups).toHaveLength(1);
    expect(merged.groups[0].tabIds).toEqual(['t1', 't2']);
    expect(merged.activeGroupId).toBe('g1');
  });

  it('drops older transient tabs when merging groups', () => {
    const first = open(emptyWorkspace(), node('a'), 't1', {
      transient: true,
    }).workspace;
    const split = open(first, node('b'), 't2', {
      transient: true,
      openToSide: true,
    }).workspace;

    const merged = mergeGroups(split);

    expect(merged.tabs['t1']).toBeUndefined();
    expect(merged.tabs['t2'].transient).toBe(true);
    expect(merged.groups[0].tabIds).toEqual(['t2']);
  });

  it('is a no-op with a single group', () => {
    const ws = open(emptyWorkspace(), node('a'), 't1').workspace;
    expect(mergeGroups(ws)).toBe(ws);
  });
});

describe('setSplitRatio', () => {
  it('clamps to a usable range and rejects non-numbers', () => {
    const ws = emptyWorkspace();
    expect(setSplitRatio(ws, 0.05).splitRatio).toBe(0.2);
    expect(setSplitRatio(ws, 0.95).splitRatio).toBe(0.8);
    expect(setSplitRatio(ws, 0.35).splitRatio).toBeCloseTo(0.35);
    expect(setSplitRatio(ws, Number.NaN)).toBe(ws);
  });
});

describe('validateWorkspace', () => {
  it('drops tabs whose node is gone and repairs focus', () => {
    let ws = open(emptyWorkspace(), node('a'), 't1').workspace;
    ws = open(ws, node('b'), 't2').workspace;
    ws = open(ws, chat('thread-1'), 't3').workspace;

    const validated = validateWorkspace(ws, CANVAS, new Set(['a']));

    expect(Object.keys(validated.tabs).sort()).toEqual(['t1', 't3']);
    expect(validated.groups[0].activeTabId).toBe('t3');
  });

  it('leaves nodes belonging to another canvas alone', () => {
    const ws = open(emptyWorkspace(), node('x', 'canvas-2'), 't1').workspace;

    const validated = validateWorkspace(ws, CANVAS, new Set());
    expect(Object.keys(validated.tabs)).toEqual(['t1']);
  });

  it('removes a group left empty by validation', () => {
    const a = open(emptyWorkspace(), node('a'), 't1').workspace;
    const b = open(a, node('b'), 't2', { openToSide: true }).workspace;

    const validated = validateWorkspace(b, CANVAS, new Set(['a']));
    expect(validated.groups).toHaveLength(1);
    expect(validated.groups[0].tabIds).toEqual(['t1']);
    expect(validated.activeGroupId).toBe('g1');
  });
});

describe('lookups', () => {
  it('resolves tabs, groups, and active tabs', () => {
    let ws = open(emptyWorkspace(), node('a'), 't1').workspace;
    ws = open(ws, node('b'), 't2', { openToSide: true }).workspace;
    const sideGroupId = ws.groups[1].id;

    expect(findTabByTarget(ws, node('a'))?.id).toBe('t1');
    expect(findTabByTarget(ws, node('zz'))).toBeNull();
    expect(groupOfTab(ws, 't2')?.id).toBe(sideGroupId);
    expect(groupOfTab(ws, 'nope')).toBeNull();
    expect(activeTabOfGroup(ws, sideGroupId)?.id).toBe('t2');
    expect(activeTabOfGroup(ws, 'nope')).toBeNull();
  });

  it('ignores activation of an unknown tab', () => {
    const ws = open(emptyWorkspace(), node('a'), 't1').workspace;
    expect(activateTab(ws, 'nope')).toBe(ws);
    expect(setActiveGroup(ws, 'nope')).toBe(ws);
  });

  it('preserves pending-creation scope when focus returns to the active group', () => {
    const ws = splitGroup(emptyWorkspace(), 'g2');
    expect(setActiveGroup(ws, ws.activeGroupId)).toBe(ws);
    const switched = setActiveGroup(ws, 'g1');
    expect(switched).not.toBe(ws);
    expect(switched.activeGroupId).toBe('g1');
  });
});

describe('device file targets', () => {
  const file = {
    kind: 'file' as const,
    canvasId: 'canvas-1',
    agentletId: 'device',
    path: '/root/a.txt',
  };

  it('identifies a file by device and path, not by its display name', () => {
    expect(isSamePreviewTarget(file, { ...file, deviceName: 'Laptop' })).toBe(
      true,
    );
    expect(isSamePreviewTarget(file, { ...file, path: '/root/b.txt' })).toBe(
      false,
    );
    expect(isSamePreviewTarget(file, { ...file, agentletId: 'other' })).toBe(
      false,
    );
  });

  it('rejects a file target whose path is not absolute', () => {
    expect(normalizePreviewTarget(file)).toEqual(file);
    expect(normalizePreviewTarget({ ...file, path: 'a.txt' })).toBeNull();
    expect(
      normalizePreviewTarget({
        kind: 'file',
        agentletId: 'device',
        path: '/root/a.txt',
      }),
    ).toEqual({
      kind: 'file',
      agentletId: 'device',
      path: '/root/a.txt',
    });
  });
});

describe('closeMovedNodeTabs', () => {
  it('closes moved source node and conversation tabs across split groups while preserving unrelated targets', () => {
    let ws = open(
      emptyWorkspace(),
      node('moved-note'),
      't-moved-note',
    ).workspace;
    ws = open(ws, node('kept-note'), 't-kept-note').workspace;
    ws = open(ws, chat('thread-chat'), 't-chat').workspace;
    ws = open(
      ws,
      { kind: 'url', canvasId: CANVAS, url: 'https://example.com/' },
      't-url',
    ).workspace;
    ws = open(
      ws,
      {
        kind: 'file',
        canvasId: CANVAS,
        agentletId: 'device',
        path: '/root/a.txt',
      },
      't-file',
    ).workspace;
    ws = open(
      ws,
      {
        kind: 'conversation',
        canvasId: 'third-space',
        nodeId: 'moved-question',
        threadId: 'thread-remote',
      },
      't-remote-conv',
    ).workspace;
    ws = open(
      ws,
      {
        kind: 'conversation',
        canvasId: CANVAS,
        nodeId: 'moved-question',
        threadId: 'thread-moved',
      },
      't-moved-conv',
      { openToSide: true },
      'g2',
    ).workspace;
    ws = activateTab(ws, 't-moved-note');

    const closed = closeMovedNodeTabs(
      ws,
      CANVAS,
      new Set(['moved-note', 'moved-question']),
    );

    expect(closed.groups).toHaveLength(1);
    expect(closed.groups[0].id).toBe('g1');
    expect(closed.groups[0].tabIds).toEqual([
      't-kept-note',
      't-chat',
      't-url',
      't-file',
      't-remote-conv',
    ]);
    expect(closed.groups[0].activeTabId).toBe('t-kept-note');
  });

  it('returns the original workspace reference when nothing matches', () => {
    const ws = open(emptyWorkspace(), node('kept'), 't1').workspace;
    expect(closeMovedNodeTabs(ws, CANVAS, new Set(['missing']))).toBe(ws);
    expect(closeMovedNodeTabs(ws, '', new Set(['kept']))).toBe(ws);
    expect(closeMovedNodeTabs(ws, CANVAS, new Set())).toBe(ws);
  });
});
