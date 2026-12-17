// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { agenetes } from './agenetes/drivers.js';
import { chatEnvelopeFromSubmission } from './agenetes/handle.js';
import { AgentThreadExecutionService } from './agent-thread-execution.js';
import { AgentInboxService } from './inbox.service.js';
import { setSourceTurnProvider } from '../canvas/source-turn.js';
import { canvasAcpNamespace } from '../workspace/paths.js';

import type { AgentThreadInvocationOptions } from './agent-thread-execution.js';
import type {
  AgentRequest,
  AgentMessageStatus,
  InboxMessage,
} from '@huabu/shared';

export {
  AgentThreadBusyError,
  AgentRequestStoppedError,
  externalBindingFromWorkloadSpec,
  spacePromptFromWorkloadSpec,
} from './agent-thread-execution.js';
export type {
  AgentThreadInvocation,
  AgentThreadInvocationOptions,
  ExternalAgentThreadTarget,
} from './agent-thread-execution.js';

export class AgentThreadService extends AgentThreadExecutionService {
  readonly inbox = new AgentInboxService(this);

  submit(
    options: AgentThreadInvocationOptions,
    source: InboxMessage['source'],
    request?: AgentRequest,
  ) {
    return this.inbox.submit(options, source, request);
  }

  async stopConversation(
    threadId: string,
    canvasId?: string,
    requestId?: string,
    reason?: 'steer',
  ) {
    canvasId ??= await this.inbox.resolveStopCanvas(threadId);
    if (canvasId && !reason) await this.inbox.pauseForStop(canvasId, threadId);
    const result = await this.stopAndWait(
      threadId,
      canvasId,
      requestId,
      reason,
    );
    if (canvasId && requestId && result.request?.accepted === false)
      await this.inbox.cancelUnacceptedRequest(canvasId, threadId, requestId);
    return result;
  }

  async messageStatus(
    canvasId: string,
    threadId: string,
    messageId: string,
  ): Promise<AgentMessageStatus> {
    const message = canvasId
      ? await this.inbox.store.get(canvasId, threadId, messageId)
      : null;
    const identity = { threadId, messageId, requestId: messageId };
    if (message?.status === 'pending' || message?.status === 'dispatching')
      return {
        ...identity,
        received: true,
        status: message.status === 'pending' ? 'queued' : 'dispatching',
      };
    const history = await agenetes.history(
      canvasAcpNamespace(canvasId),
      threadId,
      {
        withTail: true,
      },
    );
    const turn = history.turns.find(
      (turn) =>
        chatEnvelopeFromSubmission(turn.request)?.requestId ===
        (message?.payload.acceptance?.requestId ?? messageId),
    );
    if (turn) {
      const reason = turn.meta?.stopReason;
      const failed =
        reason === 'error' ||
        reason === 'not_started' ||
        turn.transcript.some((entry) => entry.type === 'error');
      return {
        ...identity,
        received: true,
        ...(chatEnvelopeFromSubmission(turn.request)?.requestId === messageId
          ? { turnAccepted: true as const }
          : {}),
        status: turn.isIncomplete
          ? this.activeAcceptance(threadId, canvasId)?.requestId ===
            (message?.payload.acceptance?.requestId ?? messageId)
            ? 'accepted'
            : 'uncertain'
          : failed
            ? 'failed'
            : reason === 'cancelled' || reason === 'aborted'
              ? 'cancelled'
              : 'completed',
        acceptance: message?.payload.acceptance,
      };
    }
    if (!message) return { ...identity, received: null, status: 'unknown' };
    return {
      ...identity,
      received: true,
      status: message.status === 'completed' ? 'accepted' : message.status,
      acceptance: message.payload.acceptance,
      error: message.error,
    };
  }
}

export const agentThreadService = new AgentThreadService();

setSourceTurnProvider((canvasId, threadId) =>
  agentThreadService.sourceTurn(canvasId, threadId),
);
