// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import { spaceDispatchBodySchema } from './space-assistant.js';

const body = (turn: Record<string, unknown>) => ({
  workspaceId: 'w1',
  requestId: 'req-1',
  canvasId: 'space-1',
  turn,
  placement: { x: 0, y: 0 },
  agentBinding: { kind: 'internal' },
});

const message = (turn: Record<string, unknown>) => {
  const parsed = spaceDispatchBodySchema.safeParse(body(turn));
  return parsed.success ? null : parsed.error.issues[0];
};

describe('spaceDispatchBodySchema', () => {
  it('accepts what POST /api/agent would accept', () => {
    expect(message({ content: 'add a column' })).toBeNull();
    expect(
      message({
        content: '',
        quotedComments: [
          {
            quote: 'a passage',
            contextBefore: '',
            contextAfter: '',
            comment: 'fix this',
            source: {
              kind: 'chat',
              canvasId: 'space-1',
              threadId: 't',
              messageId: 'm',
            },
          } as never,
        ],
      }),
    ).toBeNull();
  });

  it('refuses an empty message, with its path under turn', () => {
    expect(message({ content: ' ' })).toMatchObject({
      path: ['turn', 'content'],
      message: 'Message content is required',
    });
  });

  it('refuses a selection request with nothing selected', () => {
    expect(
      message({ content: '', inputKind: 'selection-intent' }),
    ).toMatchObject({ path: ['turn', 'canvasContext'] });
  });

  it('refuses Ink resources on a message that is not an Ink request', () => {
    expect(
      message({
        content: 'hi',
        inkResources: [{ id: 's', sources: [] } as never],
      }),
    ).toBeTruthy();
  });
});
