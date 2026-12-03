// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { escapeXmlText } from './node-element.js';

import type { RenderProfile } from './profile.js';
import type { ConversationTitle } from '@huabu/shared';

/**
 * Render the live `<conversation_title>` prompt section when the current
 * conversation's title is still eligible for agent self-titling.
 *
 * Omitted completely once the user has manually named the conversation
 * (`source === 'user'`) so the agent neither sees retitling instructions nor
 * spends tool calls attempting a protected write.
 */
export function renderConversationTitleSection(
  conversationTitle: ConversationTitle | undefined,
  profile: RenderProfile,
): string | undefined {
  if (!conversationTitle || conversationTitle.source === 'user') {
    return undefined;
  }

  const displayTitle =
    conversationTitle.title && conversationTitle.title.trim().length > 0
      ? escapeXmlText(conversationTitle.title)
      : '(untitled)';

  const example =
    profile.toolset === 'reachback'
      ? 'Example: `node "$HUABU_RFS_ENTRY" agent title "Concise topic title"` (HTTP fallback: `PUT ${HUABU_RFS_URL}/agent/${HUABU_THREAD_ID}/title` with `X-Huabu-Host-Thread-Id: ${HUABU_THREAD_ID}` and JSON `{"title": "Concise topic title"}`).'
      : 'Example: `set_conversation_title({"title": "Concise topic title"})`.';

  return [
    '<conversation_title>',
    `Current title: ${displayTitle}`,
    "Update this title only when it is untitled, a generic or cut-off placeholder (such as `Question 1` or a truncated prompt snippet), or when a multi-turn shift moves the conversation onto a genuinely different main topic. Keep titles short (~3-8 words, single-line plain text in the conversation's language). Do not update on routine follow-ups within the same topic, and do not replace structured status labels required by `<space_prompt>`.",
    example,
    '</conversation_title>',
  ].join('\n');
}
