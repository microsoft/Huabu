// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import type { ConnectionShell } from '../types/api/acp.js';

export function quoteConnectionShellArgument(
  value: string,
  shell: ConnectionShell,
): string {
  if (shell === 'powershell') {
    // PowerShell treats typographic single quotes as delimiters too.
    return `'${value.replace(/['‘’‚‛]/gu, '$&$&')}'`;
  }
  return `'${value.replace(/'/gu, "'\"'\"'")}'`;
}

export function reconnectDeviceOption(
  agentletId: string | undefined,
  shell: ConnectionShell,
): string {
  // One argument also works when an explicit ID starts with a dash.
  return agentletId
    ? ` ${quoteConnectionShellArgument(`--agentlet-id=${agentletId}`, shell)}`
    : '';
}
