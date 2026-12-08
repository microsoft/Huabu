// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { escapeXmlText } from './node-element.js';

import type { RenderProfile } from './profile.js';
import type { ChatSenderAgent } from '@huabu/shared';

/**
 * Render the `<from_agent>` section of a turn another Agent sent.
 *
 * It names the sender and states the rules in one sentence, so the sender
 * never has to introduce itself. A receiver that knows who asked tends to
 * hand its result to the asker instead of the Space, or to report back
 * unasked; the rules close those. A question goes to whoever can answer it:
 * what the request meant is the sender's to say, a decision is the person's.
 * The sender's title is quoted, escaped and bounded by the caller, so it
 * reads as a name.
 */
export function renderFromAgentSection(
  fromAgent: ChatSenderAgent | undefined,
  profile: RenderProfile,
): string | undefined {
  if (!fromAgent) return undefined;
  const name = fromAgent.label?.replace(/\s+/g, ' ').trim();
  const sender = `${name ? `"${escapeXmlText(name)}" ` : ''}(node \`${escapeXmlText(fromAgent.nodeId)}\`, thread \`${escapeXmlText(fromAgent.threadId)}\`)`;
  const rules =
    profile.toolset === 'reachback'
      ? 'Put your results on the Space. Message it only to reply once when asked, or to ask what it meant: prompt its thread without waiting for an answer. Ask the user here what only they can decide.'
      : 'Put your results on the Space. You cannot message that Agent; give your result here.';
  return [
    '<from_agent>',
    `From Agent ${sender}; "I"/"me" below is that Agent.`,
    rules,
    '</from_agent>',
  ].join('\n');
}
