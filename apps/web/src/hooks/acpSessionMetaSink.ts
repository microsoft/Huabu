// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import type { AgentStreamEvent } from '@huabu/shared';

/**
 * Subset of `AgentStreamEvent` the ACP session-meta sink consumes.
 * Kept structural (not imported from the hook file) so the sink stays
 * decoupled from this module's other concerns.
 */
export type AcpSessionMetaStreamEvent = Extract<
  AgentStreamEvent,
  {
    type:
      | 'session_mode_update'
      | 'config_options_update'
      | 'session_info_update'
      | 'session_usage_update';
  }
>;

type AcpSessionMetaSink = (event: AcpSessionMetaStreamEvent) => void;
const acpSessionMetaSinks = new Map<string, AcpSessionMetaSink>();

export function registerAcpSessionMetaSink(
  threadId: string,
  sink: AcpSessionMetaSink,
): () => void {
  acpSessionMetaSinks.set(threadId, sink);
  return () => {
    if (acpSessionMetaSinks.get(threadId) === sink) {
      acpSessionMetaSinks.delete(threadId);
    }
  };
}

/**
 * Hand a session-meta stream event to the panel mounted for the thread. With no
 * mounted panel (for example a headless reconnect) the event is dropped.
 */
export function dispatchAcpSessionMetaEvent(
  threadId: string,
  event: AcpSessionMetaStreamEvent,
): void {
  acpSessionMetaSinks.get(threadId)?.(event);
}
