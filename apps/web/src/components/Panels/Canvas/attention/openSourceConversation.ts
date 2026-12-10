// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { toast } from '@/components/Common/Toast';
import { openConversationThread } from '@/store/previewWorkspace/actions';
import { usePreviewWorkspaceStore } from '@/store/previewWorkspace/store';

/**
 * Open the conversation an Agent made or changed a node from, on the turn it
 * did so in when the source names one. The unseen dot and the toolbar's
 * source entry both go this way, so a click on either lands in the same
 * place and fails the same way.
 */
export function openSourceConversation(
  canvasId: string,
  threadId: string,
  turn?: string,
): void {
  void openConversationThread(canvasId, threadId)
    .then((tabId) => {
      if (turn)
        usePreviewWorkspaceStore
          .getState()
          .requestChatOpen(tabId, 'bottom', turn);
    })
    .catch((error: unknown) => {
      console.error('[sources] Could not open the conversation:', error);
      toast(error instanceof Error ? error.message : String(error), {
        tone: 'danger',
      });
    });
}
