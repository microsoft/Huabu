// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { isCanvasIntent } from '@huabu/shared';
import {
  readInkInterpretation,
  settleInkInterpretation,
} from '@huabu/shared/ink-interpretation';

import { selectThreadMessages, useChatStore } from '@/store/chatStore';

import { parseToolResponse } from './agentToolResults';

/**
 * What the Ink interpretation needs to know about the stream it belongs to. The
 * stream handler's own context is assignable to it.
 */
export interface InkStreamContext {
  threadId: string;
  assistantId: string;
  /** Captured at dispatch or attach; never inferred from the visible thread. */
  userMessageId?: string;
}

/**
 * `report_ink_intent` calls are kept out of the message list. Their input and
 * output are held here, per stream, until the report settles the user message's
 * interpretation or the turn is cleaned up.
 */
const hiddenInkIntentToolCalls = new Map<
  string,
  { messageId?: string; rawInput?: unknown; rawOutput?: unknown }
>();

function hiddenToolKey(ctx: InkStreamContext, toolCallId: string): string {
  return `${ctx.threadId}\0${ctx.assistantId}\0${toolCallId}`;
}

export function clearHiddenIntentCalls(threadId: string): void {
  const prefix = `${threadId}\0`;
  for (const key of hiddenInkIntentToolCalls.keys()) {
    if (key.startsWith(prefix)) hiddenInkIntentToolCalls.delete(key);
  }
}

export function clearInkInterpretationStream(ctx: InkStreamContext): void {
  const prefix = `${ctx.threadId}\0${ctx.assistantId}\0`;
  for (const key of hiddenInkIntentToolCalls.keys()) {
    if (key.startsWith(prefix)) hiddenInkIntentToolCalls.delete(key);
  }
}

function owningUserMessage(ctx: InkStreamContext) {
  const messages = selectThreadMessages(useChatStore.getState(), ctx.threadId);
  if (ctx.userMessageId) {
    return messages.find(
      (message) => message.id === ctx.userMessageId && message.role === 'user',
    );
  }
  const assistantIndex = messages.findIndex(
    (message) => message.id === ctx.assistantId,
  );
  const preceding =
    assistantIndex < 0 ? messages : messages.slice(0, assistantIndex);
  return [...preceding].reverse().find((message) => message.role === 'user');
}

export function settleTurnInkInterpretation(
  ctx: InkStreamContext,
  outcome: 'done' | 'error' | 'interrupted',
): void {
  const owner = owningUserMessage(ctx);
  if (owner?.role !== 'user' || !isCanvasIntent(owner.inputKind)) return;
  useChatStore.getState().updateMessage(ctx.threadId, owner.id, (message) => {
    if (message.role !== 'user') return message;
    const inkInterpretation = settleInkInterpretation(
      message.inkInterpretation,
      outcome,
    );
    return inkInterpretation === message.inkInterpretation
      ? message
      : { ...message, inkInterpretation };
  });
}

export function inkTurnOutcome(
  stopReason: string | undefined,
): 'done' | 'error' | 'interrupted' {
  return stopReason === 'aborted' ||
    stopReason === 'cancelled' ||
    stopReason === 'steered'
    ? 'interrupted'
    : stopReason === 'error'
      ? 'error'
      : 'done';
}

export function updateHiddenInkReport(
  ctx: InkStreamContext,
  toolCallId: string,
  data: { rawOutput?: unknown; status?: string },
): boolean {
  const hidden = hiddenInkIntentToolCalls.get(hiddenToolKey(ctx, toolCallId));
  if (!hidden) return false;
  hidden.rawOutput = data.rawOutput ?? hidden.rawOutput;
  if (data.status !== 'completed' && data.status !== 'failed') return true;
  const output =
    hidden.rawOutput === undefined
      ? null
      : parseToolResponse(
          'report_ink_intent',
          typeof hidden.rawOutput === 'string'
            ? hidden.rawOutput
            : JSON.stringify(hidden.rawOutput),
        );
  const report =
    readInkInterpretation(hidden.rawOutput) ??
    readInkInterpretation(hidden.rawInput);
  const interpretation =
    data.status === 'completed' && output?.status !== 'error' && report
      ? report
      : { state: 'failed' as const };
  if (hidden.messageId) {
    useChatStore
      .getState()
      .updateMessage(ctx.threadId, hidden.messageId, (message) =>
        message.role === 'user' &&
        message.inkInterpretation?.state !== 'reported' &&
        message.inkInterpretation?.state !== 'legacy'
          ? { ...message, inkInterpretation: interpretation }
          : message,
      );
  }
  // Retain the hidden identity until turn cleanup, including late output updates.
  return true;
}

/** Hold a hidden `report_ink_intent` call, tied to the Ink message that owns it. */
export function rememberHiddenInkIntentCall(
  ctx: InkStreamContext,
  toolCallId: string,
  rawInput: unknown,
): void {
  const owner = owningUserMessage(ctx);
  hiddenInkIntentToolCalls.set(hiddenToolKey(ctx, toolCallId), {
    rawInput,
    ...(owner?.role === 'user' && isCanvasIntent(owner.inputKind)
      ? { messageId: owner.id }
      : {}),
  });
}

export function resetHiddenInkIntentCallsForTests(): void {
  hiddenInkIntentToolCalls.clear();
}
