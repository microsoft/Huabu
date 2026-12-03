// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { agenetes } from './agenetes/drivers.js';
import { projectAgentNodeStateAlreadyLocked } from '../canvas/agent-node-projection.js';
import { space, withCanvasMutex } from '../storage/index.js';
import { canvasAcpNamespace } from '../workspace/paths.js';
import { acquireWorkspaceOperationLease } from '../workspace.js';

import type { AgentNodeTarget } from './agent-thread-resolver.js';
import type { AgentNodeProjection as AgentNodeProjectionWrite } from '@huabu/shared';
import type { CanvasNode } from '@huabu/shared/canvas-engine';

export interface AgentNodeProjection {
  threadId?: unknown;
  content?: unknown;
  status?: unknown;
  awaitingApproval?: unknown;
  invocationToken?: unknown;
  bindingState?: unknown;
  [key: string]: unknown;
}

export type AgentNodeTransition = (
  current: AgentNodeProjection,
) => Record<string, unknown> | null | Promise<Record<string, unknown> | null>;

interface AgentNodeTerminalOptions {
  consumePendingInkIntentLabel?: boolean;
}

interface LifecycleDependencies {
  transition: (
    target: AgentNodeTarget,
    update: AgentNodeTransition,
    alreadyLocked?: boolean,
  ) => Promise<void>;
  hasSubmission: (target: AgentNodeTarget) => boolean | Promise<boolean>;
}

export class AgentNodeLifecycleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentNodeLifecycleError';
  }
}

async function transitionAgentNode(
  target: AgentNodeTarget,
  update: AgentNodeTransition,
  alreadyLocked = false,
): Promise<void> {
  const apply = async () => {
    const handle = space(target.canvasId);
    const canvas = await handle.read();
    const node = (canvas?.state.nodes as CanvasNode[] | undefined)?.find(
      (candidate) => candidate.id === target.nodeId,
    );
    if (
      !node ||
      node.type !== 'question' ||
      node.data?.threadId !== target.threadId
    ) {
      throw new AgentNodeLifecycleError(
        `Agent Node ${target.nodeId} no longer owns thread ${target.threadId}`,
      );
    }
    const content = await handle.nodes.read(target.nodeId);
    if (!content) {
      throw new AgentNodeLifecycleError(
        `Agent Node ${target.nodeId} has no content record`,
      );
    }
    const patch = await update({
      ...node.data,
      content: content.record.content,
    });
    if (!patch) return;
    const { content: initialContent, ...metadata } = patch;
    const applied = await projectAgentNodeStateAlreadyLocked(
      target.canvasId,
      target.nodeId,
      {
        threadId: target.threadId,
        ...(typeof node.data.invocationToken === 'string'
          ? { expectedInvocationToken: node.data.invocationToken }
          : {}),
        ...metadata,
        ...(typeof initialContent === 'string' ? { initialContent } : {}),
      } as AgentNodeProjectionWrite,
    );
    if (!applied) {
      throw new AgentNodeLifecycleError(
        `Agent Node ${target.nodeId} lifecycle update was rejected`,
      );
    }
  };
  const lease = acquireWorkspaceOperationLease();
  try {
    return await (alreadyLocked
      ? apply()
      : withCanvasMutex(target.canvasId, apply));
  } finally {
    lease.release();
  }
}

const DEFAULT_DEPENDENCIES: LifecycleDependencies = {
  transition: transitionAgentNode,
  hasSubmission: async (target) =>
    (
      await agenetes.history(
        canvasAcpNamespace(target.canvasId),
        target.threadId,
        { withTail: true },
      )
    ).turns.length > 0,
};

/** Projects decisions only; admission and binding remain owned by their coordinators. */
export class AgentNodeLifecycle {
  constructor(
    private readonly dependencies: LifecycleDependencies = DEFAULT_DEPENDENCIES,
  ) {}

  start(
    target: AgentNodeTarget,
    prompt: string,
    invocationToken: string,
  ): Promise<void> {
    return this.dependencies.transition(target, async (current) => ({
      ...(!current.invocationToken &&
      typeof current.content === 'string' &&
      current.content.trim().length === 0 &&
      !(await this.dependencies.hasSubmission(target))
        ? { content: prompt }
        : {}),
      invocationToken,
      status: 'running',
      errorMessage: '',
      ...(current.awaitingApproval === true ? { awaitingApproval: false } : {}),
    }));
  }

  /**
   * Record that the running turn stopped at a permission request, or that
   * it has moved on. Every page reads this from the node, so the card can
   * say "waiting for you" without streaming the conversation.
   */
  approval(
    target: AgentNodeTarget,
    invocationToken: string,
    awaiting: boolean,
  ): Promise<void> {
    return this.dependencies.transition(target, (current) =>
      current.invocationToken === invocationToken &&
      current.status === 'running' &&
      (current.awaitingApproval === true) !== awaiting
        ? { awaitingApproval: awaiting }
        : null,
    );
  }

  done(
    target: AgentNodeTarget,
    invocationToken: string,
    options?: AgentNodeTerminalOptions,
  ): Promise<void> {
    return this.terminal(target, invocationToken, 'done', '', options);
  }

  error(
    target: AgentNodeTarget,
    message: string,
    invocationToken: string,
    options?: AgentNodeTerminalOptions,
  ): Promise<void> {
    return this.terminal(target, invocationToken, 'error', message, options);
  }

  bind(target: AgentNodeTarget, alreadyLocked = false): Promise<void> {
    return this.dependencies.transition(
      target,
      (current) =>
        current.bindingState === 'bound' ? null : { bindingState: 'bound' },
      alreadyLocked,
    );
  }

  acknowledge(target: AgentNodeTarget, invocationToken: string): Promise<void> {
    return this.dependencies.transition(target, (current) =>
      current.invocationToken === invocationToken &&
      (current.status === 'done' || current.status === 'error')
        ? { viewed: true }
        : null,
    );
  }

  private terminal(
    target: AgentNodeTarget,
    invocationToken: string,
    status: 'done' | 'error',
    errorMessage: string,
    options?: AgentNodeTerminalOptions,
  ): Promise<void> {
    return this.dependencies.transition(target, (current) =>
      current.invocationToken === invocationToken
        ? {
            status,
            errorMessage,
            viewed: false,
            ...(current.awaitingApproval === true
              ? { awaitingApproval: false }
              : {}),
            ...(options?.consumePendingInkIntentLabel === true &&
            current.pendingInkIntentLabel === true
              ? { pendingInkIntentLabel: false }
              : {}),
          }
        : null,
    );
  }
}

export const agentNodeLifecycle = new AgentNodeLifecycle();
