// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useEffect, useMemo } from 'react';

import { getQuestionNodeStatus } from '@huabu/shared';
import { projectAgentNodeEditableData } from '@huabu/shared/canvas-engine';

import { acknowledgeAgentNodeResult, postCanvasExecute } from '@/api/canvas';
import { rememberConversationAgentBinding } from '@/store/acpProfilesStore';
import useCanvasStore, { awaitQuestionCreation } from '@/store/canvasStore';
import {
  awaitSpaceNodeCreation,
  useSpaceDocumentStore,
} from '@/store/spaceDocumentStore';
import { pageLifecycle } from '@/utils/pageLifecycle';

import {
  conversationOwnerKey,
  refreshConversationOwner,
  subscribeConversationOwner,
  useRemoteConversationOwnerStore,
} from './remoteConversationOwner';

import type {
  AgentBinding,
  AgentConversationView,
  AgentLaunchOverrides,
  AgentIcon,
} from '@huabu/shared';
import type { Delta } from '@huabu/shared/canvas-engine';
import type { Node } from '@xyflow/react';

export type ConversationOwnerSource = {
  type?: string;
  label?: string;
  labelSource?: 'auto' | 'user' | 'agent';
  status?: 'idle' | 'running' | 'done' | 'error';
  viewed?: boolean;
  agentMode?: 'ask' | 'operate';
  agentBinding?: AgentBinding;
  agentBindingPolicy?: 'selectable' | 'fixed';
  bindingState?: 'editing' | 'bound';
  agentLaunchOverrides?: AgentLaunchOverrides;
  invocationToken?: string;
  pendingInkIntentLabel?: boolean;
  content?: unknown;
  hasAuthoredContent?: boolean;
  agentIcon?: AgentIcon;
};

const ownerPatchChains = new Map<string, Promise<void>>();

export class ConversationIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConversationIntegrityError';
  }
}

export function conversationViewForNode(
  node: Node,
  canvasId: string,
): AgentConversationView | null {
  if (node.type === 'question' && typeof node.data.threadId === 'string') {
    return {
      presentationAnchor: { canvasId, nodeId: node.id },
      conversationOwner: {
        canvasId,
        nodeId: node.id,
        threadId: node.data.threadId,
      },
    };
  }
  return null;
}

export function conversationRequestScope(
  view: AgentConversationView | null,
  activeCanvasId: string,
): {
  canvasId: string;
  anchorNodeId?: string;
  includeCanvasSelection: boolean;
} {
  return {
    canvasId: view?.conversationOwner.canvasId || activeCanvasId,
    ...(view ? { anchorNodeId: view.conversationOwner.nodeId } : {}),
    includeCanvasSelection:
      !view || view.conversationOwner.canvasId === activeCanvasId,
  };
}

export function shouldComposeConversationOwner(
  source: ConversationOwnerSource | undefined,
): boolean {
  const hasAuthoredContent =
    source?.hasAuthoredContent === true ||
    (typeof source?.content === 'string' && source.content.trim().length > 0);
  return getQuestionNodeStatus(source) === 'idle' && !hasAuthoredContent;
}

/** Prefer the conversation owner's durable binding over an ephemeral cache. */
export function resolveConversationAgentBinding(
  source: ConversationOwnerSource | undefined,
  cachedBinding: AgentBinding,
): AgentBinding {
  return source?.agentBinding ?? cachedBinding;
}

/** Lifecycle and association are never ordinary browser edits. */
export function filterClientOwnedQuestionPatch(
  _source: ConversationOwnerSource | undefined,
  patch: Record<string, unknown>,
): Record<string, unknown> | null {
  const editable = projectAgentNodeEditableData(patch);
  return Object.keys(editable).length > 0 ? editable : null;
}

export async function validateConversationView(
  view: AgentConversationView,
  options?: { allowObserved?: boolean },
): Promise<void> {
  const active = useCanvasStore.getState();
  const owner = view.conversationOwner;
  if (
    view.presentationAnchor.canvasId !== owner.canvasId ||
    view.presentationAnchor.nodeId !== owner.nodeId
  ) {
    throw new ConversationIntegrityError(
      'Conversation owner no longer matches the presentation anchor',
    );
  }
  const observed =
    useRemoteConversationOwnerStore.getState().entries[
      conversationOwnerKey(owner.canvasId, owner.nodeId, owner.threadId)
    ];
  const pooledDoc = useSpaceDocumentStore.getState().documents[owner.canvasId];
  const hasLivePooledCanvas = Boolean(
    active.canvasId !== owner.canvasId &&
    pooledDoc &&
    !pooledDoc.isLoading &&
    !pooledDoc.notFound,
  );
  if (
    observed?.error ||
    (active.canvasId !== owner.canvasId &&
      !hasLivePooledCanvas &&
      !(options?.allowObserved && observed?.owner))
  ) {
    await refreshConversationOwner(
      owner.canvasId,
      owner.nodeId,
      owner.threadId,
    );
  }
  if (active.canvasId !== owner.canvasId && !hasLivePooledCanvas) {
    return;
  }
  const targetNodes =
    active.canvasId === owner.canvasId
      ? active.nodes
      : (pooledDoc?.nodes ?? []);
  const node = targetNodes.find((candidate) => candidate.id === owner.nodeId);
  // The server validates the owner again at admission, including offscreen Spaces.
  const hasLiveOwnerCanvas =
    (active.canvasId === owner.canvasId && !active.isLoading) ||
    hasLivePooledCanvas;
  if (
    hasLiveOwnerCanvas &&
    (node?.type !== 'question' || node.data.threadId !== owner.threadId)
  ) {
    throw new ConversationIntegrityError(
      'Conversation owner no longer matches the active Agent node',
    );
  }
}

export function resolveConversationOwnerSource(
  activeCanvasId: string,
  nodes: readonly Node[],
  view: AgentConversationView | null,
): ConversationOwnerSource | undefined {
  if (!view) return undefined;
  const owner = view.conversationOwner;
  if (owner.canvasId === activeCanvasId) {
    return nodes.find(
      (node) => node.id === owner.nodeId && node.type === 'question',
    )?.data as ConversationOwnerSource | undefined;
  }
  const pooledDoc = useSpaceDocumentStore.getState().documents[owner.canvasId];
  if (pooledDoc && !pooledDoc.isLoading) {
    const pooledNode = pooledDoc.nodes.find(
      (node) => node.id === owner.nodeId && node.type === 'question',
    );
    if (pooledNode) {
      return pooledNode.data as ConversationOwnerSource;
    }
  }
  const entry =
    useRemoteConversationOwnerStore.getState().entries[
      conversationOwnerKey(owner.canvasId, owner.nodeId, owner.threadId)
    ];
  return entry?.owner?.nodeId === owner.nodeId ? entry.owner.source : undefined;
}

export function useConversationOwnerSource(
  view: AgentConversationView | null,
  observe = true,
) {
  const canvasId = view?.conversationOwner.canvasId;
  const nodeId = view?.conversationOwner.nodeId;
  const threadId = view?.conversationOwner.threadId;
  useEffect(() => {
    if (!observe || !canvasId || !nodeId || !threadId) return;
    return subscribeConversationOwner(canvasId, nodeId, threadId);
  }, [canvasId, nodeId, threadId, observe]);
  const primaryLocal = useCanvasStore((state) =>
    view?.conversationOwner.canvasId === state.canvasId
      ? (state.nodes.find(
          (node) => node.id === nodeId && node.type === 'question',
        )?.data as ConversationOwnerSource | undefined)
      : undefined,
  );
  const pooledLocal = useSpaceDocumentStore((state) => {
    if (!canvasId || !nodeId) return undefined;
    const doc = state.documents[canvasId];
    if (!doc || doc.isLoading) return undefined;
    return doc.nodes.find(
      (node) => node.id === nodeId && node.type === 'question',
    )?.data as ConversationOwnerSource | undefined;
  });
  const remote = useRemoteConversationOwnerStore((state) => {
    if (!view) return undefined;
    const owner = view.conversationOwner;
    const entry =
      state.entries[
        conversationOwnerKey(owner.canvasId, owner.nodeId, owner.threadId)
      ];
    const known = entry?.owner ?? entry?.lastKnownOwner;
    return known?.nodeId === owner.nodeId ? known.source : undefined;
  });
  const activeCanvasId = useCanvasStore((state) => state.canvasId);
  const local = canvasId === activeCanvasId ? primaryLocal : pooledLocal;
  return useMemo(() => {
    if (!local) return remote;
    if (!observe || !remote) return local;
    // Keep local editable drafts; lifecycle comes from the same observation as remote views.
    return {
      ...local,
      status: remote.status,
      invocationToken: remote.invocationToken,
      viewed: remote.viewed,
    };
  }, [local, remote, observe]);
}

async function applyConversationOwnerPatch(
  view: AgentConversationView,
  patch: Record<string, unknown>,
): Promise<void> {
  const owner = view.conversationOwner;
  await Promise.all([
    awaitQuestionCreation(owner.canvasId, owner.nodeId),
    awaitSpaceNodeCreation(owner.canvasId, owner.nodeId),
  ]);
  const editable = filterClientOwnedQuestionPatch(undefined, patch);
  if (!editable || Object.keys(editable).length !== Object.keys(patch).length) {
    throw new Error('Agent Node lifecycle and association are server-owned');
  }
  if (useCanvasStore.getState().canvasId !== owner.canvasId) {
    await validateConversationView(view);
  }
  const wirePatch = Object.fromEntries(
    Object.entries(editable).filter(([, value]) => value !== undefined),
  );
  const response = await postCanvasExecute(owner.canvasId, {
    edits: [
      {
        commands: [
          {
            type: 'MERGE_NODE_DATA',
            patches: [{ nodeId: owner.nodeId, patch: wirePatch }],
          },
        ],
      },
    ],
  });
  if (!response.edits[0]?.results[0]?.applied) {
    throw new Error('Conversation owner node could not be updated');
  }

  const current = useCanvasStore.getState();
  if (
    current.canvasId === response.canvasId &&
    current.version === response.fromVersion
  ) {
    current.applyServerDeltas(
      (response.deltas ?? []) as Delta[],
      response.toVersion,
      response.pendingEffects,
      false,
      response.nodeContentRevisions
        ? { nodeContentRevisions: response.nodeContentRevisions }
        : undefined,
    );
  }
  if (current.canvasId !== owner.canvasId) {
    await refreshConversationOwner(
      owner.canvasId,
      owner.nodeId,
      owner.threadId,
      { fresh: true },
    );
  }
}

const draftSaves = new Map<string, Promise<void>>();

pageLifecycle.register('conversation-drafts', {
  flush: async () => {
    const { canvasId, nodes } = useCanvasStore.getState();
    await Promise.all(
      nodes
        .filter((node) => node.type === 'question')
        .map((node) => draftSaves.get(`${canvasId}\0${node.id}`)),
    );
  },
});

function draftKey(view: AgentConversationView): string {
  return `${view.conversationOwner.canvasId}\0${view.conversationOwner.nodeId}`;
}

export function saveConversationDraft(
  view: AgentConversationView,
  patch: {
    agentBinding: AgentBinding;
    agentMode: 'ask' | 'operate';
    agentIcon?: unknown;
  },
): Promise<void> {
  const save = patchConversationOwnerNode(view, patch).then(async () => {
    if (draftSaves.get(draftKey(view)) !== save) return;
    const state = useCanvasStore.getState();
    const source = resolveConversationOwnerSource(
      state.canvasId,
      state.nodes,
      view,
    );
    const actual = source?.agentBinding;
    if (!source && state.canvasId !== view.conversationOwner.canvasId) return;
    if (
      !actual ||
      actual.kind !== patch.agentBinding.kind ||
      (actual.kind === 'external' &&
        patch.agentBinding.kind === 'external' &&
        actual.profileId !== patch.agentBinding.profileId) ||
      source?.agentMode !== patch.agentMode
    ) {
      throw new ConversationIntegrityError(
        'Agent selection changed before the draft was acknowledged',
      );
    }
    rememberConversationAgentBinding(patch.agentBinding);
  });
  draftSaves.set(draftKey(view), save);
  // Keep a rejected save available to the send guard until an explicit retry.
  void save.catch(() => undefined);
  return save;
}

export async function saveConversationWorkingDirectoryOverride(
  view: AgentConversationView,
  workingDirPath: string | null,
): Promise<void> {
  const state = useCanvasStore.getState();
  const source = resolveConversationOwnerSource(
    state.canvasId,
    state.nodes,
    view,
  );
  if (!source) {
    throw new ConversationIntegrityError(
      'Conversation owner no longer matches the active Agent node',
    );
  }

  const nextOverrides = { ...source.agentLaunchOverrides };
  if (workingDirPath === null) delete nextOverrides.workingDirPath;
  else nextOverrides.workingDirPath = workingDirPath.trim();

  await patchConversationOwnerNode(view, {
    agentLaunchOverrides:
      Object.keys(nextOverrides).length > 0 ? nextOverrides : null,
  });
}

export async function awaitConversationDraft(
  view: AgentConversationView,
): Promise<void> {
  await Promise.all([
    awaitQuestionCreation(
      view.conversationOwner.canvasId,
      view.conversationOwner.nodeId,
    ),
    awaitSpaceNodeCreation(
      view.conversationOwner.canvasId,
      view.conversationOwner.nodeId,
    ),
  ]);
  await draftSaves.get(draftKey(view));
}

export async function acknowledgeConversationResult(
  view: AgentConversationView,
  source: ConversationOwnerSource | undefined,
): Promise<void> {
  if (
    !source ||
    source.viewed ||
    (source.status !== 'done' && source.status !== 'error')
  )
    return;
  await acknowledgeAgentNodeResult(
    view.conversationOwner.canvasId,
    view.conversationOwner.nodeId,
    { invocationToken: source.invocationToken ?? null },
  );
}

export function patchConversationOwnerNode(
  view: AgentConversationView,
  patch: Record<string, unknown>,
): Promise<void> {
  const owner = view.conversationOwner;
  const key = `${owner.canvasId}\0${owner.nodeId}`;
  const previous = ownerPatchChains.get(key) ?? Promise.resolve();
  const current = pageLifecycle.run('updating', () =>
    previous
      .catch(() => undefined)
      .then(() => applyConversationOwnerPatch(view, patch)),
  );
  ownerPatchChains.set(key, current);
  return current.finally(() => {
    if (ownerPatchChains.get(key) === current) ownerPatchChains.delete(key);
  });
}
