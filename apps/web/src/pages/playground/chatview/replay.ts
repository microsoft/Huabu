// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { projectTaskCompleteResults } from '@/components/Messages/AIMessage/groupParts';
import {
  historyMessageIds,
  keepUnsentMessages,
} from '@/store/chatHistoryCache';
import { findPendingPermissionRequestId } from '@/store/chatTypes';

import type { ChatHistoryPage } from '@/store/chatHistoryCache';
import type { AssistantSegment, ChatMessage } from '@/store/chatTypes';

export const session = {
  threadId: 'synthetic-review',
  canvasId: 'synthetic',
  ownerCanvasId: 'synthetic',
  conversationView: null,
};

const history = Array.from(
  { length: 30 },
  (_, i): ChatMessage => ({
    id: `review-${i}:0`,
    historyTurnId: `review-${i}`,
    role: 'assistant',
    segments: [
      {
        kind: 'text',
        text: `### Checkpoint ${i + 1}\n\nThe **reader** keeps the source position while the build continues.\n\n\`\`\`ts\n${Array.from({ length: 8 }, (_, j) => `const sample${i}_${j} = ${i * 8 + j};`).join('\n')}\n\`\`\``,
      },
    ],
  }),
);

export const lastPage = 4;
export const permissionTick = 180;
export const endTick = 600;
const question = 'Compare two builds while the checks are running.';
const requestId = 'synthetic-build-review';
const local: ChatMessage = {
  role: 'user',
  id: 'local',
  requestId,
  content: question,
  delivery: 'confirming',
};
const confirmed: ChatMessage = {
  role: 'user',
  id: 'run:0',
  requestId,
  historyTurnId: 'run',
  content: question,
};
const intro: AssistantSegment = {
  kind: 'text',
  text:
    '## Live build review\n\n' +
    Array.from(
      { length: 18 },
      (_, i) =>
        `**Trace ${i + 1}.** Compare the visible source line with the previous frame. Keep reading while the two checks progress.`,
    ).join('\n\n'),
};
const output = Array.from(
  { length: 120 },
  (_, i) =>
    `### Result ${i + 1}\n\nVerified **batch ${i + 1}** against the saved snapshot.\n\n\`\`\`ts\nconst verified${i + 1} = true;\n\`\`\`\n\n`,
).join('');

const pauseAt = output.lastIndexOf('### Result', permissionTick * 16);

function tool(id: string, progress: number): AssistantSegment {
  return {
    kind: 'tool',
    variant: 'generic',
    toolCallId: id,
    title: `${id} · ${progress}%`,
    command: `check ${id.toLowerCase()}`,
    status: progress === 100 ? 'completed' : 'in_progress',
  };
}

// The replay clock stops at the request until the local simulator resolves it.
export function replay(tick: number, page: number, expanded: boolean) {
  const pages: ChatHistoryPage[] = [];
  for (let n = page; n >= 0; n--) {
    const start = history.length - (n + 1) * 6;
    pages.push({
      limit: 6,
      loaded: true,
      messageIds: history.slice(start, start + 7).map((m) => m.id),
    });
  }
  const older = history.slice(history.length - (page + 1) * 6);
  const ids = historyMessageIds(pages, older);
  const messages = ids.map((id) => {
    const message = history.find((m) => m.id === id);
    if (!message) throw new Error(`Missing history row ${id}`);
    return message;
  });
  const segments: AssistantSegment[] = [
    {
      kind: 'text',
      text: expanded
        ? '### Preview loaded\n\n' +
          Array.from({ length: 6 }, (_, i) => `Image detail ${i + 1}`).join(
            '\n\n',
          )
        : 'Preview pending',
    },
    intro,
    tool('Build', Math.min(100, Math.floor(tick / 3))),
    tool('Tests', Math.min(100, Math.floor(tick / 5))),
    { kind: 'text', text: output.slice(0, Math.min(tick * 16, pauseAt)) },
  ];
  if (tick >= permissionTick)
    segments.push({
      kind: 'permission',
      requestId: 'simulated-review',
      toolCall: { title: 'Review generated files' },
      options: [],
      ...(tick > permissionTick ? { resolution: { cancelled: true } } : {}),
    });
  if (tick > permissionTick)
    segments.push({
      kind: 'text',
      text: output.slice(pauseAt, tick === endTick ? undefined : tick * 16),
    });
  const live: ChatMessage = {
    id: 'run:1',
    role: 'assistant',
    segments: projectTaskCompleteResults(segments),
  };
  const snapshot =
    tick === 0
      ? [...messages, local, live]
      : keepUnsentMessages(
          [...messages, local],
          [...messages, confirmed, live],
        );
  return {
    messages: snapshot,
    pages,
    pending: findPendingPermissionRequestId(snapshot),
    tick,
  };
}

export type Replay = ReturnType<typeof replay>;
