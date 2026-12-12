// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  retainedRequestId,
  sendToSpaceAssistant,
} from '@/components/Panels/Canvas/spaceAssistantDispatch';
import { captureAgentTurnSources } from '@/hooks/agentTurnController';
import { getDefaultAgentBinding } from '@/store/acpProfilesStore';
import {
  selectThreadDraft,
  selectThreadExcludeCanvasSelection,
  selectThreadPendingAttachments,
  selectThreadQuotedComments,
  useChatStore,
} from '@/store/chatStore';

import type { ChatSession } from '@/hooks/useChatSession';

/**
 * Send the conversation's draft to the Space Assistant instead of to its own
 * Agent. What the draft holds, the quoted comments, the attachments and the
 * selection it was written about, goes the way it would go with a turn; once the
 * Server has the message the draft is consumed as a started turn consumes it, and
 * a message it did not take stays in the box.
 *
 * Resolves `true` when the Server accepted the message.
 */
/** The request id kept for a draft whose answer may have been lost, by conversation. */
const held = new Map<string, { key: string; id: string }>();

export async function sendDraftToSpaceAssistant(
  session: ChatSession,
  prompt: string,
): Promise<boolean> {
  const chat = useChatStore.getState();
  const quotedComments = selectThreadQuotedComments(chat, session.threadId);
  if (!prompt && !quotedComments.length) return false;
  if (quotedComments.some((item) => !item.comment.trim())) return false;
  const draft = selectThreadDraft(chat, session.threadId);
  const excludeCanvasSelection = selectThreadExcludeCanvasSelection(
    chat,
    session.threadId,
  );
  const pending = selectThreadPendingAttachments(chat, session.threadId);
  const excerpt =
    session.canvasId === session.ownerCanvasId
      ? chat.selectionAttachment
      : null;
  const sources = captureAgentTurnSources(
    session,
    excludeCanvasSelection ? { nodeIds: [], strokeSelection: {} } : undefined,
  );
  const attachments = [...pending, ...(excerpt ? [excerpt] : [])];
  // The same id only for the same submission, all of it: the words, the quoted
  // comments, the attachments and the selection, in this Space.
  const request = retainedRequestId(
    held.get(session.threadId),
    JSON.stringify([
      sources.canvasId,
      prompt,
      quotedComments,
      attachments,
      sources.canvasContext,
    ]),
  );
  held.set(session.threadId, request);
  const accepted = await sendToSpaceAssistant({
    canvasId: sources.canvasId,
    turn: {
      inputKind: 'text',
      content: prompt,
      canvasContext: sources.canvasContext,
      ...(attachments.length ? { attachments } : {}),
      ...(quotedComments.length
        ? {
            quotedComments: quotedComments.map(
              ({ quote, contextBefore, contextAfter, comment, source }) => ({
                quote,
                contextBefore,
                contextAfter,
                comment,
                ...(source ? { source } : {}),
              }),
            ),
          }
        : {}),
    },
    sourceNodeIds: sources.canvasContext.selectedNodes.map((node) => node.id),
    agentBinding: getDefaultAgentBinding(),
    requestId: request.id,
  });
  if (!accepted) return false;
  held.delete(session.threadId);
  const current = useChatStore.getState();
  current.consumeDraft(session.threadId, draft, quotedComments);
  if (excludeCanvasSelection)
    current.setExcludeCanvasSelection(session.threadId, false);
  // Only what was sent: the composer stayed open meanwhile, and anything added
  // since belongs to the next message.
  const stillPending = selectThreadPendingAttachments(
    current,
    session.threadId,
  );
  for (let index = stillPending.length - 1; index >= 0; index--) {
    if (pending.includes(stillPending[index] as (typeof pending)[number]))
      current.removePendingAttachment(session.threadId, index);
  }
  if (excerpt && current.selectionAttachment === excerpt)
    current.setSelectionAttachment(null);
  return true;
}
