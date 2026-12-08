// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { escapeXmlText } from './node-element.js';

import type { RenderProfile } from './profile.js';
import type { ChatSenderAgent } from '@huabu/shared';

/** What follows the sender's node and thread on the section's first line. */
const SENDER_LINE_END = '; "I"/"me" below is that Agent.';

/**
 * How a `<from_agent>` section names its sender's node and thread. A Space
 * import finds these in stored turn text and rewrites them, so the form is
 * written and read through this one pair. The pattern matches only the pair
 * that ends the sender line; a title is written without backticks, so it
 * cannot stand in for it.
 */
export const SENDER_IDS_PATTERN =
  /\(node `([^`]+)`, thread `([^`]+)`\)(?=; "I"\/"me" below is that Agent\.$)/m;
export function formatSenderIds(nodeId: string, threadId: string): string {
  return `(node \`${escapeXmlText(nodeId)}\`, thread \`${escapeXmlText(threadId)}\`)`;
}

/**
 * Render the `<from_agent>` section of a turn another Agent sent.
 *
 * It names the sender and states the rules in one sentence, so the sender
 * never has to introduce itself. A receiver that knows who asked tends to
 * hand its result to the asker instead of the Space, or to report back
 * unasked; the rules close those. A question goes to whoever can answer it:
 * what the request meant is the sender's to say, a decision is the person's.
 *
 * A sender still holding this turn's response open reads the answer there and
 * cannot take a prompt until it ends, so the receiver answers and asks in the
 * turn's own answer; prompting it would only be refused as busy while each
 * waits for the other.
 *
 * The sender's title is quoted, escaped and bounded by the caller, so it
 * reads as a name.
 */
export function renderFromAgentSection(
  fromAgent: ChatSenderAgent | undefined,
  profile: RenderProfile,
): string | undefined {
  if (!fromAgent) return undefined;
  const name = fromAgent.label?.replace(/`/g, "'").replace(/\s+/g, ' ').trim();
  const sender = `${name ? `"${escapeXmlText(name)}" ` : ''}${formatSenderIds(fromAgent.nodeId, fromAgent.threadId)}`;
  const rules =
    profile.toolset !== 'reachback'
      ? 'Put your results on the Space. You cannot message that Agent; give your result here.'
      : fromAgent.waiting
        ? 'Put your results on the Space. It is waiting for your answer to this turn: give any reply it asked for, or ask what it meant, in that answer, and do not message it. Ask the user here what only they can decide.'
        : 'Put your results on the Space. Message it only to reply once when asked, or to ask what it meant: prompt its thread without waiting for an answer. Ask the user here what only they can decide.';
  return [
    '<from_agent>',
    `From Agent ${sender}${SENDER_LINE_END}`,
    rules,
    '</from_agent>',
  ].join('\n');
}
