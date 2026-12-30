// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import type {
  CanvasPreviewWorkspace,
  PreviewGroup,
  PreviewTab,
} from '@/store/previewWorkspace/model';
import type { Node } from '@xyflow/react';

const RETAINABLE_NODE_TYPES = new Set([
  'note',
  'frame',
  'data',
  'text',
  'pdf',
  'office',
  'question',
  'fileReference',
]);

export const MAX_INACTIVE_BROWSER_PDF_TABS = 3;

export function canRetainPreviewNode(node: Node): boolean {
  return RETAINABLE_NODE_TYPES.has(node.type ?? '');
}

export function selectRetainedPreviewTabs(
  group: PreviewGroup,
  workspace: CanvasPreviewWorkspace,
  retainableTabIds: ReadonlySet<string>,
  browserPdfTabIds?: ReadonlySet<string>,
  recentChatTabs: readonly string[] = [],
): PreviewTab[] {
  const activeTabId = group.activeTabId;
  if (!activeTabId) return [];

  let warmTab: PreviewTab | undefined;
  const inactiveBrowserPdfTabs: PreviewTab[] = [];
  for (const tabId of group.tabIds) {
    if (tabId === activeTabId) continue;
    const tab = workspace.tabs[tabId];
    if (!tab || !retainableTabIds.has(tabId)) continue;
    if (!warmTab || tab.lastActiveSeq > warmTab.lastActiveSeq) warmTab = tab;
    if (browserPdfTabIds?.has(tabId)) {
      inactiveBrowserPdfTabs.push(tab);
    }
  }

  inactiveBrowserPdfTabs.sort((a, b) => b.lastActiveSeq - a.lastActiveSeq);

  const retainedIds = new Set<string>([activeTabId]);
  for (const id of recentChatTabs)
    if (retainableTabIds.has(id)) retainedIds.add(id);
  if (warmTab) retainedIds.add(warmTab.id);
  for (const tab of inactiveBrowserPdfTabs.slice(
    0,
    MAX_INACTIVE_BROWSER_PDF_TABS,
  )) {
    retainedIds.add(tab.id);
  }

  return group.tabIds.flatMap((tabId) => {
    const tab = workspace.tabs[tabId];
    return tab && retainedIds.has(tabId) ? [tab] : [];
  });
}
