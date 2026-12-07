// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import {
  AGENT_DESCRIPTION_MAX_LENGTH,
  readAgentDescription,
  withAgentDescription,
} from './agent-description.js';

describe('agent description', () => {
  it('reads one trimmed line and treats anything else as absent', () => {
    expect(
      readAgentDescription({ description: '  Huabu repo,\n  code changes ' }),
    ).toBe('Huabu repo, code changes');
    expect(readAgentDescription({ description: '   ' })).toBeUndefined();
    expect(readAgentDescription({ description: 42 })).toBeUndefined();
    expect(readAgentDescription({ icon: 'x' })).toBeUndefined();
    expect(readAgentDescription(undefined)).toBeUndefined();
  });

  it('sets the description beside other keys and removes it when emptied', () => {
    const icon = { shape: 'cloud', color: 'blue' };
    expect(withAgentDescription({ icon }, ' Reviews  PRs ')).toEqual({
      icon,
      description: 'Reviews PRs',
    });
    expect(
      withAgentDescription({ icon, description: 'Reviews PRs' }, '  '),
    ).toEqual({ icon });
    expect(withAgentDescription(undefined, '')).toEqual({});
  });

  it('keeps at most the documented length', () => {
    const stored = withAgentDescription(
      undefined,
      'x'.repeat(AGENT_DESCRIPTION_MAX_LENGTH + 50),
    );
    expect(readAgentDescription(stored)).toHaveLength(
      AGENT_DESCRIPTION_MAX_LENGTH,
    );
  });
});
