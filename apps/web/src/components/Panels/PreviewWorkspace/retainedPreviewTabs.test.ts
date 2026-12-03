// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import {
  createEmptyWorkspace,
  openTarget,
} from '@/store/previewWorkspace/model';

import {
  canRetainPreviewNode,
  MAX_INACTIVE_BROWSER_PDF_TABS,
  selectRetainedPreviewTabs,
} from './retainedPreviewTabs';

import type { Node } from '@xyflow/react';

function node(id: string, type: string): Node {
  return { id, type, position: { x: 0, y: 0 }, data: {} };
}

describe('selectRetainedPreviewTabs', () => {
  it('keeps the active tab and the most recent eligible inactive tab', () => {
    let workspace = createEmptyWorkspace('g1');
    workspace = openTarget(
      workspace,
      { kind: 'node', canvasId: 'canvas', nodeId: 'a' },
      {},
      { tabId: 'a' },
    ).workspace;
    workspace = openTarget(
      workspace,
      { kind: 'node', canvasId: 'canvas', nodeId: 'b' },
      {},
      { tabId: 'b' },
    ).workspace;
    workspace = openTarget(
      workspace,
      { kind: 'node', canvasId: 'canvas', nodeId: 'c' },
      {},
      { tabId: 'c' },
    ).workspace;

    expect(
      selectRetainedPreviewTabs(
        workspace.groups[0],
        workspace,
        new Set(['a', 'b', 'c']),
      ).map((tab) => tab.id),
    ).toEqual(['b', 'c']);
  });

  it('does not retain inactive iframe or media previews', () => {
    let workspace = createEmptyWorkspace('g1');
    workspace = openTarget(
      workspace,
      { kind: 'node', canvasId: 'canvas', nodeId: 'web' },
      {},
      { tabId: 'web' },
    ).workspace;
    workspace = openTarget(
      workspace,
      { kind: 'node', canvasId: 'canvas', nodeId: 'note' },
      {},
      { tabId: 'note' },
    ).workspace;

    expect(
      selectRetainedPreviewTabs(
        workspace.groups[0],
        workspace,
        new Set(['note']),
      ).map((tab) => tab.id),
    ).toEqual(['note']);
  });

  it('retains ordinary Questions and file references, but not view-only Space previews', () => {
    expect(canRetainPreviewNode(node('question', 'question'))).toBe(true);
    expect(canRetainPreviewNode(node('fileRef', 'fileReference'))).toBe(true);
    expect(canRetainPreviewNode(node('preview', 'spacePreview'))).toBe(false);
  });

  it('retains up to MAX_INACTIVE_BROWSER_PDF_TABS recent inactive browser-PDF tabs alongside the warm tab and evicts older ones', () => {
    expect(MAX_INACTIVE_BROWSER_PDF_TABS).toBe(3);

    let workspace = createEmptyWorkspace('g1');
    for (const id of ['pdf1', 'pdf2', 'pdf3', 'pdf4', 'note', 'chat']) {
      workspace = openTarget(
        workspace,
        { kind: 'node', canvasId: 'canvas', nodeId: id },
        {},
        { tabId: id },
      ).workspace;
    }

    const retained = selectRetainedPreviewTabs(
      workspace.groups[0],
      workspace,
      new Set(['pdf1', 'pdf2', 'pdf3', 'pdf4', 'note', 'chat']),
      new Set(['pdf1', 'pdf2', 'pdf3', 'pdf4']),
    );

    // Active tab (`chat`), warm tab (`note`), and the 3 most recent inactive
    // browser-PDF tabs (`pdf2`, `pdf3`, `pdf4`) stay mounted in tab-strip order;
    // `pdf1` is evicted.
    expect(retained.map((tab) => tab.id)).toEqual([
      'pdf2',
      'pdf3',
      'pdf4',
      'note',
      'chat',
    ]);
  });
});
