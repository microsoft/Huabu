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
