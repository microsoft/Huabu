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
      { id: 'why', role: 'status', status: 'error', detail: 'No provider' },
    ];
    expect(withOwnerFailure(failed, 'No provider', 'token-1')).toBe(failed);
  });

  it('is left out when there is nothing to report or nothing to close', () => {
    const transcript = [sent];
    expect(withOwnerFailure(transcript, undefined, 'token-1')).toBe(transcript);
    expect(withOwnerFailure([], 'No provider', 'token-1')).toEqual([]);
    const undelivered: ChatMessage[] = [
      sent,
      { id: 'local', role: 'user', content: 'Again', delivery: 'undelivered' },
    ];
    expect(withOwnerFailure(undelivered, 'No provider', 'token-1')).toBe(
      undelivered,
    );
  });
});
