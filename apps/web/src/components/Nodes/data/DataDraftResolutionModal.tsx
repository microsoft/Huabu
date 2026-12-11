// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useTranslation } from 'react-i18next';

import { parseAndNormalizeDataNodeContent } from '@huabu/shared/data-node-validation';

import { Button } from '@/components/Common/Button';
import { Modal } from '@/components/Common/Modal';
import useCanvasStore from '@/store/canvasStore';
import {
  getDirtyDataPreviewEntries,
  registerInteractiveDataDraftResolver,
  useDataPreviewDraftStore,
  type DataDraftResolutionOutcome,
  type DataDraftResolutionRequest,
  type DirtyDataPreviewDraftEntry,
} from '@/store/dataPreviewDraftStore';
import { findTabByTarget } from '@/store/previewWorkspace/model';
import { usePreviewWorkspaceStore } from '@/store/previewWorkspace/store';
import { getSpaceSnapshot } from '@/store/spaceDocumentStore';

import { saveDataPreviewDraft } from './dataPreviewDraftActions';

interface ActiveDataDraftResolution extends DataDraftResolutionRequest {
  resolve: (outcome: DataDraftResolutionOutcome) => void;
}

interface ResolutionModalSnapshot {
  current: ActiveDataDraftResolution | null;
  primaryHostId: number | null;
}

let activeResolution: ActiveDataDraftResolution | null = null;
let nextHostId = 1;
const mountedHostIds: number[] = [];
const listeners = new Set<() => void>();
let snapshot: ResolutionModalSnapshot = {
  current: null,
  primaryHostId: null,
};

function emitChange(): void {
  const nextPrimary = mountedHostIds[0] ?? null;
  if (
    snapshot.current !== activeResolution ||
    snapshot.primaryHostId !== nextPrimary
  ) {
    snapshot = {
      current: activeResolution,
      primaryHostId: nextPrimary,
    };
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot(): ResolutionModalSnapshot {
  return snapshot;
}

function focusFirstAffectedPreviewTab(
  entries: DirtyDataPreviewDraftEntry[],
): void {
  const first = entries[0];
  if (!first?.canvasId || !first.nodeId) return;
  const preview = usePreviewWorkspaceStore.getState();
  if (preview.mode !== 'studio' && preview.canvasId !== first.canvasId) return;
  const tab = findTabByTarget(preview.workspace, {
    kind: 'node',
    canvasId: first.canvasId,
    nodeId: first.nodeId,
  });
  if (tab) {
    preview.activateTab(tab.id);
  }
}

function settleActiveResolution(outcome: DataDraftResolutionOutcome): void {
  if (!activeResolution) return;
  const current = activeResolution;
  activeResolution = null;
  emitChange();
  current.resolve(outcome);
}

export function isDataDraftResolutionHostMounted(): boolean {
  return mountedHostIds.length > 0;
}

export function isDataDraftResolutionOpen(): boolean {
  return activeResolution !== null;
}

export function cancelDataDraftResolution(reason?: 'close' | 'move'): void {
  if (reason && activeResolution?.reason !== reason) return;
  settleActiveResolution('cancelled');
}

export function requestDataDraftResolution(
  request: DataDraftResolutionRequest,
): Promise<DataDraftResolutionOutcome> {
  if (mountedHostIds.length === 0 || request.signal?.aborted) {
    return Promise.resolve('cancelled');
  }
  const initialEntries = getDirtyDataPreviewEntries({
    ...(request.canvasId !== undefined ? { canvasId: request.canvasId } : {}),
    ...(request.nodeIds ? { nodeIds: request.nodeIds } : {}),
  });
  if (initialEntries.length === 0) {
    return Promise.resolve('saved');
  }

  settleActiveResolution('cancelled');
  return new Promise<DataDraftResolutionOutcome>((resolve) => {
    const onAbort = () => {
      if (activeResolution === next) {
        settleActiveResolution('cancelled');
      }
    };
    const next: ActiveDataDraftResolution = {
      ...request,
      resolve: (outcome) => {
        request.signal?.removeEventListener('abort', onAbort);
        resolve(outcome);
      },
    };
    request.signal?.addEventListener('abort', onAbort, { once: true });
    activeResolution = next;
    emitChange();
  });
}

registerInteractiveDataDraftResolver({
  isMounted: isDataDraftResolutionHostMounted,
  isOpen: isDataDraftResolutionOpen,
  request: requestDataDraftResolution,
  cancel: cancelDataDraftResolution,
});

function resolveNodeDisplayLabel(
  entry: DirtyDataPreviewDraftEntry,
  fallbackLabel: string,
): string {
  const space = entry.canvasId ? getSpaceSnapshot(entry.canvasId) : null;
  if (space && Array.isArray(space.nodes)) {
    const matched = space.nodes.find((node) => node.id === entry.nodeId);
    const label =
      typeof matched?.data?.label === 'string' ? matched.data.label.trim() : '';
    if (label) return label;
  }
  const canvasState =
    typeof useCanvasStore.getState === 'function'
      ? useCanvasStore.getState()
      : undefined;
  if (
    canvasState?.canvasId === entry.canvasId &&
    Array.isArray(canvasState.nodes)
  ) {
    const matched = canvasState.nodes.find((node) => node.id === entry.nodeId);
    const label =
      typeof matched?.data?.label === 'string' ? matched.data.label.trim() : '';
    if (label) return label;
  }
  return entry.nodeId || fallbackLabel;
}

export function DataDraftResolutionModal() {
  const { t } = useTranslation();
  const [hostId] = useState(() => nextHostId++);
  const [isSaving, setIsSaving] = useState(false);
  const saveButtonRef = useRef<HTMLButtonElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const { current, primaryHostId } = useSyncExternalStore(
    subscribe,
    getSnapshot,
    getSnapshot,
  );
  const isPrimaryHost = primaryHostId === hostId;
  const sessions = useDataPreviewDraftStore((state) => state.sessions);

  useLayoutEffect(() => {
    mountedHostIds.push(hostId);
    emitChange();
    return () => {
      const index = mountedHostIds.indexOf(hostId);
      if (index >= 0) mountedHostIds.splice(index, 1);
      if (mountedHostIds.length === 0 && activeResolution) {
        settleActiveResolution('cancelled');
      } else {
        emitChange();
      }
    };
  }, [hostId]);

  useEffect(() => {
    setIsSaving(false);
  }, [current]);

  const entries = current
    ? getDirtyDataPreviewEntries({
        ...(current.canvasId !== undefined
          ? { canvasId: current.canvasId }
          : {}),
        ...(current.nodeIds ? { nodeIds: current.nodeIds } : {}),
      })
    : [];

  // Re-subscribe `sessions` so edits/saves/conflicts immediately re-evaluate.
  void sessions;

  useEffect(() => {
    if (!current || !isPrimaryHost || isSaving) return;
    if (entries.length === 0) {
      settleActiveResolution('saved');
    }
  }, [current, entries.length, isPrimaryHost, isSaving]);

  if (!current || !isPrimaryHost || entries.length === 0) return null;

  const entryStates = entries.map((entry) => {
    const validation = parseAndNormalizeDataNodeContent(
      entry.session.draftText,
      entry.session.activeSchema,
    );
    const blockingError = !validation.ok
      ? t('dataNode.validationError', { message: validation.message })
      : entry.session.conflict
        ? t('dataNode.conflictTitle')
        : null;
    const saveFailure = entry.session.saveError
      ? t('dataNode.saveError', { message: entry.session.saveError })
      : null;
    return {
      entry,
      label: resolveNodeDisplayLabel(entry, t('dataNode.defaultLabel')),
      canSave:
        Boolean(entry.canvasId) && validation.ok && !entry.session.conflict,
      blockingError,
      saveFailure,
    };
  });

  const canSaveAll = entryStates.every((item) => item.canSave);
  const isMove = current.reason === 'move';

  const handleCancel = () => {
    if (isSaving) return;
    focusFirstAffectedPreviewTab(entries);
    settleActiveResolution('cancelled');
  };

  const handleDiscard = () => {
    if (isSaving) return;
    useDataPreviewDraftStore
      .getState()
      .clearSessions(entries.map((entry) => entry.key));
    settleActiveResolution('discarded');
  };

  const handleSave = async () => {
    if (isSaving || !canSaveAll) return;
    setIsSaving(true);
    try {
      for (const { entry } of entryStates) {
        const result = await saveDataPreviewDraft(entry.canvasId, entry.nodeId);
        if (!result.ok) {
          setIsSaving(false);
          return;
        }
      }
      settleActiveResolution('saved');
    } catch {
      setIsSaving(false);
    }
  };

  return (
    <Modal
      isOpen
      title={
        isMove
          ? t('dataNode.unsavedMoveModalTitle')
          : t('dataNode.unsavedCloseModalTitle')
      }
      description={
        isMove
          ? t('dataNode.unsavedMoveModalBody', {
              destination:
                current.destinationTitle ?? t('spacePreview.untitledSpace'),
            })
          : t('dataNode.unsavedCloseModalBody')
      }
      initialFocusRef={canSaveAll ? saveButtonRef : cancelButtonRef}
      onClose={handleCancel}
      className="w-[28rem]"
      footer={
        <div className="flex items-center justify-end gap-2">
          <Button
            ref={cancelButtonRef}
            variant="outline"
            tone="neutral"
            size="sm"
            disabled={isSaving}
            onClick={handleCancel}
            data-testid="data-draft-resolution-cancel"
          >
            {t('dataNode.cancel')}
          </Button>
          <Button
            variant="solid"
            tone="danger"
            size="sm"
            disabled={isSaving}
            onClick={handleDiscard}
            data-testid="data-draft-resolution-discard"
          >
            {t('dataNode.discardChanges')}
          </Button>
          <Button
            ref={saveButtonRef}
            variant="solid"
            tone="neutral"
            size="sm"
            disabled={!canSaveAll || isSaving}
            onClick={() => void handleSave()}
            data-testid="data-draft-resolution-save"
          >
            {isSaving ? t('dataNode.saving') : t('dataNode.save')}
          </Button>
        </div>
      }
    >
      <div className="mt-3 flex flex-col gap-2 text-sm">
        <ul className="border-edge-default bg-bg-default divide-edge-default divide-y rounded-md border">
          {entryStates.map(({ entry, label, blockingError, saveFailure }) => (
            <li key={entry.key} className="px-3 py-2">
              <p className="text-fg-default truncate text-xs font-medium">
                {label}
              </p>
              {blockingError && (
                <p
                  role="alert"
                  className="text-danger mt-1 text-xs"
                  data-testid="data-draft-resolution-error"
                >
                  {blockingError}
                </p>
              )}
              {!blockingError && saveFailure && (
                <p
                  role="alert"
                  className="text-danger mt-1 text-xs"
                  data-testid="data-draft-resolution-error"
                >
                  {saveFailure}
                </p>
              )}
            </li>
          ))}
        </ul>
      </div>
    </Modal>
  );
}
