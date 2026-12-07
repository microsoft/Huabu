// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import type { ToolResponse } from '@huabu/shared';

/**
 * Parse a tool result string into a proper ToolResponse.
 *
 * The server already wraps every tool result in a
 * `{ tool, status, ... }` envelope (see
 * apps/server/src/modules/agent/agent.service.ts). We accept that
 * envelope verbatim, accept bare JSON values as `{ status: 'success',
 * data }`, and treat parse failures as an error envelope so a
 * malformed payload can never masquerade as a successful tool result
 * (which would mislead canvas-write style tools that downstream code
 * applies blind).
 */
export function parseToolResponse(
  toolName: string,
  raw: string | undefined,
): ToolResponse<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === 'object' &&
      'tool' in parsed &&
      'status' in parsed
    ) {
      return parsed as ToolResponse<string, unknown>;
    }
    // Valid JSON but not the standard envelope — treat as a successful
    // result whose payload IS the parsed value.
    return { tool: toolName, status: 'success', data: parsed };
  } catch (err) {
    // Truncate the raw text in the error message to keep the chat
    // bubble readable; the full raw value is preserved on `data.raw`
    // for debugging.
    const preview = raw.length > 200 ? `${raw.slice(0, 200)}…` : raw;
    console.error(
      '[useAgentStream] tool result was not valid JSON',
      toolName,
      err,
    );
    return {
      tool: toolName,
      status: 'error',
      error: `Tool returned non-JSON output: ${preview}`,
      data: { raw },
    } as ToolResponse<string, unknown>;
  }
}

/**
 * Normalize an internal tool's success payload before it gets
 * shallow-merged with the call args on `data.data`.
 *
 * Most tools return an object payload that merges cleanly, but
 * `snapshot_nodes` returns a bare array (`SnapshotEntry[]`) — spreading
 * that into the args object would corrupt the merge with numeric keys.
 * Wrap it under `snapshots` so the rich renderer (`SnapshotNodesCard`)
 * can read a stable shape.
 */
export function normalizeInternalToolResultData(
  toolName: string,
  data: unknown,
): Record<string, unknown> {
  if (toolName === 'snapshot_nodes' && Array.isArray(data)) {
    return { snapshots: data };
  }
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    return data as Record<string, unknown>;
  }
  return {};
}
