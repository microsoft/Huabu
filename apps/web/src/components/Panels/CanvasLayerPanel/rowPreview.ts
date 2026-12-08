// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { hasNodePreview } from '@/components/Nodes/previews';
import { openPreviewNode } from '@/store/previewWorkspace/actions';
import { usePreviewWorkspaceStore } from '@/store/previewWorkspace/store';

/** `no-preview` means the node has nothing to open, so the row only focuses it. */
export type RowPreviewResult = 'opened' | 'no-preview';

/**
 * Opens a node's Preview from a Layers or Topics row: a transient tab for a
 * single click, a permanent one for a double-click, which is how a Preview tab
 * itself is kept. An Agent opens its conversation, and only when it has one.
 */
export function openRowPreview(
  node: { id: string; type?: string; data: Record<string, unknown> },
  options: { permanent: boolean },
): RowPreviewResult {
  const transient = !options.permanent;
  if (node.type === 'question') {
    const threadId = node.data.threadId;
    if (typeof threadId !== 'string' || !threadId) return 'no-preview';
    // Opening a conversation from a row is the person's choice of Agent.
    const tabId = openPreviewNode(node.id, { transient, userInitiated: true });
    if (tabId) {
      usePreviewWorkspaceStore.getState().requestChatOpen(tabId, 'bottom');
    }
    return 'opened';
  }
  if (!hasNodePreview(node.type ?? '')) return 'no-preview';
  openPreviewNode(node.id, { transient });
  return 'opened';
}
