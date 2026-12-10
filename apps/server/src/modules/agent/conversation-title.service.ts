// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { threadIdentityKey } from '@agenetes/runtime';

import {
  chatInputText,
  rfsSetAgentTitleRequestSchema,
  setConversationTitleBodySchema,
} from '@huabu/shared';
import {
  acceptsConversationTitle,
  normalizeAcpConversationTitle,
  normalizeConversationTitle,
  normalizeConversationTitleSource,
} from '@huabu/shared/conversation-title';

import { agenetes } from './agenetes/drivers.js';
import { chatEnvelopeFromSubmission } from './agenetes/handle.js';
import {
  conversationTitleNodeStore,
  type QuestionTitleSnapshot,
} from './conversation-title-node-store.js';
import { getLogger } from '../../utils/logger.js';
import { publishCanvasUpdate } from '../canvas/canvas-sync.js';
import { withCanvasMutex } from '../canvas/write-coordinator.js';
import { extractTitleFromText } from '../preprocessing/utils.js';
import { canvasAcpNamespace } from '../workspace/paths.js';

import type { ThreadRecord } from '@agenetes/agenetes';
import type { AgentMetadata } from '@agenetes/protocol';
import type {
  ConversationTitle,
  QueryConversationTitlesResponse,
  RfsSetAgentTitleReason,
} from '@huabu/shared';

export const CONVERSATION_TITLE_METADATA_KEY = 'huabuConversationTitle';

function storedTitle(record: ThreadRecord): ConversationTitle {
  const raw = record.hostMetadata?.[CONVERSATION_TITLE_METADATA_KEY];
  if (!raw || typeof raw !== 'object') return { title: null, source: null };
  const candidate = raw as Record<string, unknown>;
  const source = normalizeConversationTitleSource(candidate.source);
  const title = typeof candidate.title === 'string' ? candidate.title : null;
  return title && source ? { title, source } : { title: null, source: null };
}

function acpTitle(record: ThreadRecord): string | null {
  const saved = storedTitle(record);
  return (
    normalizeAcpConversationTitle(record.state?.metadata?.sessionInfo?.title) ??
    (saved.source === 'acp' ? normalizeAcpConversationTitle(saved.title) : null)
  );
}

export function effectiveConversationTitle(
  record?: ThreadRecord,
): ConversationTitle {
  if (!record) return { title: null, source: null };
  const saved = storedTitle(record);
  const title =
    saved.source === 'acp'
      ? normalizeAcpConversationTitle(saved.title)
      : normalizeConversationTitle(saved.title);
  if (title && (saved.source === 'user' || saved.source === 'agent'))
    return { title, source: saved.source };
  const acp = acpTitle(record);
  if (acp) return { title: acp, source: 'acp' };
  if (title && saved.source === 'fallback')
    return { title, source: 'fallback' };
  return { title: null, source: null };
}

export interface SetAgentConversationTitleResult {
  exists: boolean;
  title: ConversationTitle;
  updated: boolean;
  reason?: RfsSetAgentTitleReason;
}

export interface ConversationTitleDependencies {
  questions?: typeof conversationTitleNodeStore;
  readRecord: (
    canvasId: string,
    threadId: string,
  ) => ThreadRecord | undefined | Promise<ThreadRecord | undefined>;
  updateHostMetadata: (
    canvasId: string,
    threadId: string,
    patch: Record<string, unknown>,
  ) => void | Promise<void>;
  firstPrompt: (
    canvasId: string,
    threadId: string,
  ) => string | undefined | Promise<string | undefined>;
  notifications: (
    canvasId: string,
    threadId: string,
  ) => AsyncIterable<AgentMetadata>;
  publishTitleInvalidation?: (canvasId: string, threadId: string) => void;
  onError: (error: unknown) => void;
}

const defaultPublishTitleInvalidation = (canvasId: string, threadId: string) =>
  publishCanvasUpdate(canvasId, {
    type: 'invalidate',
    data: { conversationTitleThreadId: threadId },
  });

const defaults: ConversationTitleDependencies = {
  questions: conversationTitleNodeStore,
  readRecord: async (canvasId, threadId) =>
    await agenetes.record(canvasAcpNamespace(canvasId), threadId),
  updateHostMetadata: async (canvasId, threadId, patch) => {
    await agenetes.updateHostMetadata(
      canvasAcpNamespace(canvasId),
      threadId,
      patch,
    );
  },
  firstPrompt: async (canvasId, threadId) => {
    const { turns } = await agenetes.history(
      canvasAcpNamespace(canvasId),
      threadId,
      { withTail: true },
    );
    for (const turn of turns) {
      const user = chatEnvelopeFromSubmission(turn.request)?.user;
      const text = user ? chatInputText(user) : undefined;
      if (text?.trim()) return text;
    }
    return undefined;
  },
  notifications: (canvasId, threadId) =>
    agenetes.notifications(threadId, canvasAcpNamespace(canvasId)),
  publishTitleInvalidation: defaultPublishTitleInvalidation,
  onError: (error) =>
    getLogger('conversation-title').warn(
      { err: error },
      'Conversation title update failed',
    ),
};

/** Shared conversation naming policy across unbound Chat and Question nodes. */
export class ConversationTitleService {
  private readonly subscriptions = new Map<string, symbol>();

  constructor(
    private readonly deps: ConversationTitleDependencies = defaults,
  ) {}

  async hasConversation(canvasId: string, threadId: string): Promise<boolean> {
    const question = await this.deps.questions?.read(canvasId, threadId);
    if (question) return true;
    return Boolean(await this.deps.readRecord(canvasId, threadId));
  }

  async get(canvasId: string, threadId: string): Promise<ConversationTitle> {
    const question = await this.deps.questions?.read(canvasId, threadId);
    if (question) return question.title;
    const record = await this.deps.readRecord(canvasId, threadId);
    const effective = effectiveConversationTitle(record);
    if (!record || effective.title) return effective;
    const title = normalizeConversationTitle(
      extractTitleFromText(
        (await this.deps.firstPrompt(canvasId, threadId)) ?? '',
      ),
    );
    return { title, source: title ? 'fallback' : null };
  }

  /**
   * Resolve the conversation title to surface in this turn's prompt context.
   * Before Turn 1 has persisted a thread record, derives the same deterministic
   * first-prompt fallback that `start()` will record so Turn 1 sees it.
   */
  async resolvePromptTitle(
    canvasId: string,
    threadId: string,
    content: string,
  ): Promise<ConversationTitle> {
    const existing = await this.get(canvasId, threadId);
    if (existing.title !== null || existing.source !== null) {
      return existing;
    }
    const fallback = normalizeConversationTitle(extractTitleFromText(content));
    return { title: fallback, source: 'fallback' };
  }

  async query(
    canvasId: string,
    threadIds: string[],
  ): Promise<QueryConversationTitlesResponse> {
    return {
      titles: Object.fromEntries(
        await Promise.all(
          threadIds.map(async (id) => [id, await this.get(canvasId, id)]),
        ),
      ),
    };
  }

  async setUserTitle(
    canvasId: string,
    threadId: string,
    title: string,
  ): Promise<ConversationTitle | null> {
    const parsed = setConversationTitleBodySchema.safeParse({ title });
    if (!parsed.success) throw new Error('Invalid conversation title');
    const user = normalizeConversationTitle(parsed.data.title);
    if (!user) throw new Error('Invalid conversation title');
    if (!(await this.writeTitle(canvasId, threadId, user, 'user'))) return null;
    return this.get(canvasId, threadId);
  }

  async setAgentTitle(
    canvasId: string,
    threadId: string,
    title: string,
  ): Promise<SetAgentConversationTitleResult> {
    const parsed = rfsSetAgentTitleRequestSchema.safeParse({ title });
    if (!parsed.success) throw new Error('Invalid conversation title');
    const normalized = normalizeConversationTitle(parsed.data.title);
    if (!normalized) throw new Error('Invalid conversation title');

    return withCanvasMutex(canvasId, async () => {
      const question = await this.deps.questions?.read(canvasId, threadId);
      if (question && this.deps.questions) {
        if (question.title.source === 'user') {
          return {
            exists: true,
            title: question.title,
            updated: false,
            reason: 'user_title_protected',
          };
        }
        if (
          question.title.title === normalized &&
          question.title.source === 'agent'
        ) {
          return {
            exists: true,
            title: question.title,
            updated: false,
            reason: 'unchanged',
          };
        }
        const wrote = await this.deps.questions.write(
          canvasId,
          threadId,
          question,
          (current) =>
            current.title.source === 'user'
              ? null
              : { title: normalized, source: 'agent' },
          true,
        );
        const after = await this.deps.questions.read(canvasId, threadId);
        if (!wrote) {
          return {
            exists: true,
            title: after?.title ?? question.title,
            updated: false,
            reason: 'user_title_protected',
          };
        }
        return {
          exists: true,
          title: after?.title ?? { title: normalized, source: 'agent' },
          updated: true,
        };
      }

      const record = await this.deps.readRecord(canvasId, threadId);
      if (!record) {
        return {
          exists: false,
          title: { title: null, source: null },
          updated: false,
        };
      }
      const current = effectiveConversationTitle(record);
      if (current.source === 'user') {
        return {
          exists: true,
          title: current,
          updated: false,
          reason: 'user_title_protected',
        };
      }
      const saved = storedTitle(record);
      if (
        (saved.title === normalized && saved.source === 'agent') ||
        (current.title === normalized && current.source === 'agent')
      ) {
        if (saved.title !== normalized || saved.source !== 'agent') {
          await this.deps.updateHostMetadata(canvasId, threadId, {
            [CONVERSATION_TITLE_METADATA_KEY]: {
              title: normalized,
              source: 'agent',
            },
          });
        }
        return {
          exists: true,
          title: { title: normalized, source: 'agent' },
          updated: false,
          reason: 'unchanged',
        };
      }
      await this.deps.updateHostMetadata(canvasId, threadId, {
        [CONVERSATION_TITLE_METADATA_KEY]: {
          title: normalized,
          source: 'agent',
        },
      });
      (this.deps.publishTitleInvalidation ?? defaultPublishTitleInvalidation)(
        canvasId,
        threadId,
      );
      return {
        exists: true,
        title: { title: normalized, source: 'agent' },
        updated: true,
      };
    });
  }

  /** Prepare the deterministic first-prompt fallback without invoking an LLM. */
  initialize(
    canvasId: string,
    threadId: string,
    prompt: string,
  ): Promise<void> {
    return this.ensureFallback(canvasId, threadId, prompt);
  }

  /** Preprocess remains an entry for fallback naming without returning a stage patch. */
  async initializeQuestion(
    canvasId: string,
    nodeId: string,
    prompt: string,
  ): Promise<void> {
    try {
      const question = await this.deps.questions?.read(
        canvasId,
        undefined,
        nodeId,
      );
      if (!question || question.content !== prompt) return;
      await this.prepare(canvasId, question.threadId, prompt, question);
    } catch (error) {
      this.deps.onError(error);
    }
  }

  /** Await durable fallback before dispatching a turn. */
  async ensureFallback(
    canvasId: string,
    threadId: string,
    prompt: string,
  ): Promise<void> {
    try {
      await this.prepare(canvasId, threadId, prompt);
    } catch (error) {
      this.deps.onError(error);
    }
  }

  async start(
    canvasId: string,
    threadId: string,
    prompt: string,
  ): Promise<void> {
    await this.ensureFallback(canvasId, threadId, prompt);
  }

  private async prepare(
    canvasId: string,
    threadId: string | undefined,
    prompt: string,
    expected?: QuestionTitleSnapshot,
  ) {
    const question = await this.deps.questions?.read(
      canvasId,
      threadId,
      expected?.nodeId,
    );
    if (
      expected &&
      (!question ||
        question.content !== expected.content ||
        question.threadId !== expected.threadId)
    )
      return;
    const record = threadId
      ? await this.deps.readRecord(canvasId, threadId)
      : undefined;
    if (!record && !question) return;
    const saved = question?.title ?? effectiveConversationTitle(record);
    if (
      question?.protected ||
      saved.source === 'user' ||
      saved.source === 'agent'
    )
      return;
    const firstPrompt =
      (threadId && record
        ? await this.deps.firstPrompt(canvasId, threadId)
        : undefined) ??
      (question?.content.trim() || prompt);
    if (!saved.title || (question && saved.source === 'fallback')) {
      const fallback = normalizeConversationTitle(
        extractTitleFromText(firstPrompt),
      );
      if (fallback)
        await this.writeTitle(
          canvasId,
          threadId,
          fallback,
          'fallback',
          question ?? undefined,
        );
    }
    return { firstPrompt, question: question ?? undefined };
  }

  private async acceptAcpTitle(
    canvasId: string,
    threadId: string,
    value: unknown,
  ): Promise<void> {
    const title = normalizeAcpConversationTitle(value);
    if (!title) return;
    await this.writeTitle(canvasId, threadId, title, 'acp');
  }

  /** Install at realization, before session bootstrap; notifications are persist-then-notify. */
  subscribe(canvasId: string, threadId: string): void {
    if (!canvasId || !threadId) return;
    const key = threadIdentityKey({
      namespace: canvasAcpNamespace(canvasId),
      threadId,
    });
    if (this.subscriptions.has(key)) return;
    const token = Symbol();
    this.subscriptions.set(key, token);
    void (async () => {
      try {
        const stream = this.deps.notifications(canvasId, threadId);
        const record = await this.deps.readRecord(canvasId, threadId);
        // Register before replaying persisted state so bootstrap updates are
        // buffered, including a blank update following a useful cached title.
        try {
          await this.acceptAcpTitle(
            canvasId,
            threadId,
            record ? acpTitle(record) : undefined,
          );
        } catch (error) {
          this.deps.onError(error);
        }
        for await (const meta of stream) {
          try {
            await this.acceptAcpTitle(
              canvasId,
              threadId,
              meta.sessionInfo?.title,
            );
          } catch (error) {
            this.deps.onError(error);
          }
        }
      } catch (error) {
        this.deps.onError(error);
      } finally {
        if (this.subscriptions.get(key) === token)
          this.subscriptions.delete(key);
      }
    })();
  }

  /** Replace the current title only when its source permits the incoming update. */
  private async writeTitle(
    canvasId: string,
    threadId: string | undefined,
    title: string,
    source: NonNullable<ConversationTitle['source']>,
    expected?: QuestionTitleSnapshot,
  ): Promise<boolean> {
    return withCanvasMutex(canvasId, () =>
      this.writeTitleAlreadyLocked(canvasId, threadId, title, source, expected),
    );
  }

  private async writeTitleAlreadyLocked(
    canvasId: string,
    threadId: string | undefined,
    title: string,
    source: NonNullable<ConversationTitle['source']>,
    expected?: QuestionTitleSnapshot,
  ): Promise<boolean> {
    const question = await this.deps.questions?.read(
      canvasId,
      threadId,
      expected?.nodeId,
    );
    if (expected && !question) return false;
    if (question && this.deps.questions) {
      return this.deps.questions.write(
        canvasId,
        threadId,
        expected ?? question,
        (current) => {
          if (
            !acceptsConversationTitle(current.title, source) ||
            (source !== 'user' &&
              source !== 'agent' &&
              (current.protected ||
                (expected && current.content !== expected.content)))
          )
            return null;
          return { title, source };
        },
        true,
      );
    }
    if (!threadId) return false;
    const record = await this.deps.readRecord(canvasId, threadId);
    if (!record) return false;
    const current = effectiveConversationTitle(record);
    if (!acceptsConversationTitle(current, source)) return false;
    const saved = storedTitle(record);
    if (saved.title !== title || saved.source !== source) {
      await this.deps.updateHostMetadata(canvasId, threadId, {
        [CONVERSATION_TITLE_METADATA_KEY]: { title, source },
      });
      (this.deps.publishTitleInvalidation ?? defaultPublishTitleInvalidation)(
        canvasId,
        threadId,
      );
    }
    return true;
  }
}

export const conversationTitleService = new ConversationTitleService();
