// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { parseAndNormalizeDataNodeContent } from '@huabu/shared/data-node-validation';

import { ApiError } from '@/api/_client';
import {
  CanvasConflictError,
  getNodeContent,
  putNodeContent,
} from '@/api/canvas';
import { i18n } from '@/i18n';
import * as canvasStoreModule from '@/store/canvasStore';
import {
  dataPreviewDraftKey,
  useDataPreviewDraftStore,
} from '@/store/dataPreviewDraftStore';

export type SaveDataPreviewDraftResult =
  | { ok: true; formatted: string }
  | {
      ok: false;
      reason: 'missing' | 'validation' | 'conflict' | 'error';
      message: string;
    };

export async function saveDataPreviewDraft(
  canvasId: string,
  nodeId: string,
  options?: {
    expectRevision?: string;
    fallbackRawContent?: string;
  },
): Promise<SaveDataPreviewDraftResult> {
  const key = dataPreviewDraftKey(canvasId, nodeId);
  const store = useDataPreviewDraftStore.getState();
  const session = key ? store.sessions[key] : undefined;
  if (!key || !session) {
    return {
      ok: false,
      reason: 'missing',
      message: i18n.t('dataNode.unsavedDraftBlocked'),
    };
  }

  const validation = parseAndNormalizeDataNodeContent(
    session.draftText,
    session.activeSchema,
  );
  if (!validation.ok) {
    return {
      ok: false,
      reason: 'validation',
      message: validation.message,
    };
  }

  if (!options?.expectRevision && session.conflict) {
    return {
      ok: false,
      reason: 'conflict',
      message: i18n.t('dataNode.conflictTitle'),
    };
  }

  const expectRevision = options?.expectRevision ?? session.baseRev;
  store.patchSession(key, (current) => ({ ...current, saveError: null }));

  try {
    await putNodeContent(canvasId, nodeId, {
      nodeType: 'data',
      content: validation.formatted,
      expectRev: expectRevision,
    });
    if (
      'adoptRemoteNodeContent' in canvasStoreModule &&
      typeof canvasStoreModule.adoptRemoteNodeContent === 'function'
    ) {
      await canvasStoreModule
        .adoptRemoteNodeContent(canvasId, [nodeId])
        .catch(() => undefined);
    }
    useDataPreviewDraftStore.getState().clearSession(key);
    return { ok: true, formatted: validation.formatted };
  } catch (error) {
    const isConflict =
      (error instanceof CanvasConflictError &&
        error.code === 'NODE_CONTENT_CONFLICT') ||
      (error instanceof ApiError && error.status === 409);
    if (isConflict) {
      let latestRev =
        error instanceof CanvasConflictError && error.currentRev
          ? error.currentRev
          : expectRevision;
      let latestContent = options?.fallbackRawContent ?? session.baselineText;
      let latestSchema = session.activeSchema;
      try {
        const latest = await getNodeContent(canvasId, nodeId);
        if (latest && !latest.contentMissing) {
          latestRev = latest.rev;
          latestContent = latest.content;
          latestSchema = latest.dataSchema ?? null;
        }
      } catch {
        // Keep draft intact even if secondary fetch fails.
      }
      useDataPreviewDraftStore.getState().patchSession(key, (current) => ({
        ...current,
        activeSchema: latestSchema,
        conflict: {
          latestRev,
          latestContent,
          latestSchema,
        },
      }));
      return {
        ok: false,
        reason: 'conflict',
        message: i18n.t('dataNode.conflictTitle'),
      };
    }

    const message = error instanceof Error ? error.message : String(error);
    useDataPreviewDraftStore.getState().patchSession(key, (current) => ({
      ...current,
      saveError: message,
    }));
    return {
      ok: false,
      reason: 'error',
      message,
    };
  }
}
