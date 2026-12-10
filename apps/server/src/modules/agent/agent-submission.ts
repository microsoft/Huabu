// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { chatInputText, isCanvasIntent } from '@huabu/shared';

import { renderExternalAgentInputs } from './acp/preprocessor.js';
import { createChatSubmission } from './agenetes/handle.js';
import {
  assertInkModelCapability,
  InkModelCapabilityError,
} from './agent.service.js';
import { envelopeHasImage } from './conversation/envelope.js';
import { renderInternalAgentInputs } from './conversation/prompt/build-prompt.js';
import { planSkillDispatch } from './skill-model-routing.js';

import type { HuabuSubmission } from './agenetes/handle.js';
import type { ChatEnvelope } from './conversation/envelope.js';
import type { AgentBinding, ConversationTitle } from '@huabu/shared';
import type { FastifyBaseLogger } from 'fastify';

export { InkModelCapabilityError };

export async function prepareAgentSubmission(options: {
  binding: AgentBinding;
  envelope: ChatEnvelope;
  threadId: string;
  canvasId?: string;
  modelId?: string;
  resolveConversationTitle?: (
    canvasId: string,
    threadId: string,
    content: string,
  ) => Promise<ConversationTitle | undefined>;
  logger: FastifyBaseLogger;
}): Promise<HuabuSubmission> {
  const {
    binding,
    envelope,
    threadId,
    canvasId,
    modelId,
    resolveConversationTitle,
    logger,
  } = options;
  const isIntentTurn = isCanvasIntent(envelope.user.inputKind);
  if (binding.kind === 'external') {
    const conversationTitle =
      !isIntentTurn && canvasId && threadId
        ? await resolveConversationTitle?.(
            canvasId,
            threadId,
            chatInputText(envelope.user),
          )
        : undefined;
    const rendered = await renderExternalAgentInputs({
      envelope,
      agentAlias: binding.alias,
      canvasId: canvasId ?? null,
      ...(conversationTitle ? { conversationTitle } : {}),
      logger,
    });
    return createChatSubmission(envelope, rendered);
  }

  const skillDispatch = planSkillDispatch(envelope.skills.resolved);
  const runsSkillAuthoring = skillDispatch.closeLiveHandle;
  const conversationTitle =
    !isIntentTurn && !runsSkillAuthoring && canvasId && threadId
      ? await resolveConversationTitle?.(
          canvasId,
          threadId,
          chatInputText(envelope.user),
        )
      : undefined;
  const rendered = await renderInternalAgentInputs(envelope, {
    canvasId: canvasId ?? null,
    ...(conversationTitle ? { conversationTitle } : {}),
  });
  await assertInkModelCapability({
    envelope,
    workloadType: skillDispatch.workloadType,
    modelRole: skillDispatch.modelRole,
    hasImage: runsSkillAuthoring ? envelopeHasImage(envelope) : undefined,
    threadId,
    canvasId,
    modelId,
  });
  return createChatSubmission(envelope, rendered);
}
