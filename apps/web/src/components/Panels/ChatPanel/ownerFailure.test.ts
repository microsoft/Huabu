// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import { withOwnerFailure } from './ownerFailure';

import type { ChatMessage } from '@/store/chatTypes';

const sent: ChatMessage = {
  id: 't1:0',
  historyTurnId: 't1',
  role: 'user',
  content: 'Do it',
};

describe('the reason a node-owned run failed', () => {
  it('closes a transcript that history rebuilt without it', () => {
    expect(withOwnerFailure([sent], 'No provider', 'token-1')).toEqual([
      sent,
      {
        id: 'owner-failure:token-1',
        role: 'status',
        status: 'error',
        detail: 'No provider',
      },
    ]);
  });

  it('is not repeated under an error the transcript already ends with', () => {
    const failed: ChatMessage[] = [
      sent,
      {
        id: 't1:1',
        historyTurnId: 't1',
        role: 'status',
        status: 'error',
        detail: 'No provider',
      },
    ];
    expect(withOwnerFailure(failed, 'No provider', 'token-1')).toBe(failed);
  });

  it('is the only row of a transcript whose first run left no turn', () => {
    expect(withOwnerFailure([], 'No provider', 'token-1')).toMatchObject([
      { role: 'status', status: 'error', detail: 'No provider' },
    ]);
  });

  it('is left out when there is nothing to report or a newer send follows', () => {
    const transcript = [sent];
    expect(withOwnerFailure(transcript, undefined, 'token-1')).toBe(transcript);
    // Sent after the failure and not yet answered for by the owner.
    for (const next of [
      { id: 'local', role: 'user', content: 'Again' },
      { id: 'local', role: 'user', content: 'Again', delivery: 'undelivered' },
    ] satisfies ChatMessage[]) {
      const moved = [sent, next];
      expect(withOwnerFailure(moved, 'No provider', 'token-1')).toBe(moved);
    }
  });
});
