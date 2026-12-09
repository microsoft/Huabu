// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import { classifyAgentFailure } from './agentFailure';

describe('classifyAgentFailure', () => {
  it('recognizes an Agent that exited while starting, without the device suffix', () => {
    expect(
      classifyAgentFailure(
        "Failed to spawn external agent 'GitHub Copilot (Mac.local: darwin arm64)': Session bootstrap failed: Agent exited during 'initialize' (code 1): not signed in",
      ),
    ).toEqual({
      kind: 'exitedEarly',
      agent: 'GitHub Copilot',
      reason: 'not signed in',
    });
  });

  it('has no reason when the Agent printed nothing', () => {
    expect(
      classifyAgentFailure(
        "Failed to spawn external agent 'GitHub Copilot (Mac.local: darwin arm64)': Session bootstrap failed: Agent exited during 'initialize' (code 1)",
      ),
    ).toEqual({ kind: 'exitedEarly', agent: 'GitHub Copilot' });
  });

  it('recognizes other spawn failures and a full device', () => {
    expect(
      classifyAgentFailure(
        "Failed to spawn external agent 'Claude': command not found",
      ),
    ).toEqual({
      kind: 'startFailed',
      agent: 'Claude',
      reason: 'command not found',
    });
    expect(
      classifyAgentFailure('External agent capacity is exhausted: limit 4'),
    ).toEqual({ kind: 'capacity' });
  });

  it('leaves any other message alone', () => {
    expect(classifyAgentFailure('Rate limit reached')).toBeNull();
    expect(classifyAgentFailure(undefined)).toBeNull();
  });
});
