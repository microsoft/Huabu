// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

interface AgentletMachineDisplayMetadata {
  hostname?: string;
  platform?: string;
  arch?: string;
}

export function formatAgentletDeviceDisplayName(
  machine?: AgentletMachineDisplayMetadata,
): string {
  const hostname = machine?.hostname?.trim() || 'Agentlet';
  const environment = [machine?.platform, machine?.arch]
    .map((value) => value?.trim())
    .filter(Boolean)
    .join(' ');
  return environment ? `${hostname}: ${environment}` : hostname;
}

/**
 * The name a device goes by: the one its owner saved for it, otherwise the
 * identity its machine reports.
 */
export function resolveAgentletDeviceDisplayName(
  agentletId: string,
  machine: AgentletMachineDisplayMetadata | undefined,
  savedNames: Readonly<Record<string, string>>,
): string {
  return Object.hasOwn(savedNames, agentletId)
    ? savedNames[agentletId]
    : formatAgentletDeviceDisplayName(machine);
}

/**
 * Re-point an automatic Profile alias (`Agent (device)`, with an optional
 * ` [harness]` tag appended when two Profiles would share one name) at a
 * device's new name. Returns undefined when the alias does not carry one of
 * `previousNames` in that exact position, which is how an alias the user
 * wrote themselves is told apart and left alone.
 */
export function renameDeviceInAutomaticAlias(
  alias: string,
  previousNames: readonly string[],
  newName: string,
): string | undefined {
  for (const previous of previousNames) {
    if (previous === newName) continue;
    const tail = alias.match(/( \[[^\]]+\])?$/)?.[0] ?? '';
    const head = alias.slice(0, alias.length - tail.length);
    const marker = ` (${previous})`;
    if (head.length > marker.length && head.endsWith(marker)) {
      return `${head.slice(0, -marker.length)} (${newName})${tail}`;
    }
  }
  return undefined;
}
