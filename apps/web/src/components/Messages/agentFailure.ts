// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

export type AgentFailureKind = 'exitedEarly' | 'capacity' | 'startFailed';

export interface AgentFailure {
  kind: AgentFailureKind;
  /** The Agent's name without its device suffix, when the message has one. */
  agent?: string;
  /** What the Agent itself printed before it exited, when the Server has it. */
  reason?: string;
}

/**
 * Recognize the Server's messages for an Agent that could not be started, so
 * the chat can say what happened in plain words. The Server words these
 * itself (spawn orchestrator and Agentlet); anything else is shown as is.
 */
export function classifyAgentFailure(
  detail: string | undefined,
): AgentFailure | null {
  if (!detail) return null;
  const alias = /external agent '([^']+)'/i.exec(detail)?.[1];
  const agent = alias?.replace(/\s*\(.*\)$/, '').trim() || undefined;
  if (/Agent exited during/i.test(detail)) {
    const reason = /Agent exited during '[^']*'(?:\s*\([^)]*\))?:\s*([\s\S]+)$/
      .exec(detail)?.[1]
      ?.trim();
    return { kind: 'exitedEarly', agent, ...(reason ? { reason } : {}) };
  }
  if (/External agent capacity is exhausted/i.test(detail)) {
    return { kind: 'capacity' };
  }
  if (/Failed to spawn external agent/i.test(detail)) {
    const reason = /external agent '[^']*':\s*([\s\S]+)$/i
      .exec(detail)?.[1]
      ?.trim();
    return { kind: 'startFailed', agent, ...(reason ? { reason } : {}) };
  }
  return null;
}
