// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useEffect, useRef, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/Common/Button';
import { Modal } from '@/components/Common/Modal';
import useCanvasStore from '@/store/canvasStore';
import { usePanelStore } from '@/store/panelStore';
import { useWorkspaceStore } from '@/store/workspaceStore';

import type {
  MoveSelectionAffectedNode,
  MoveSelectionResolutionDetails,
} from '@huabu/shared';

export interface MoveConfirmationRequest {
  canvasId: string;
  workspaceId: string | null;
  destinationTitle: string;
  details: MoveSelectionResolutionDetails;
}

interface ActiveMoveConfirmation extends MoveConfirmationRequest {
  resolve: (confirmed: boolean) => void;
}

let activeConfirmation: ActiveMoveConfirmation | null = null;
let mountedHosts = 0;
const listeners = new Set<() => void>();

function emitChange(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot(): ActiveMoveConfirmation | null {
  return activeConfirmation;
}

function settleActiveConfirmation(confirmed: boolean): void {
  if (!activeConfirmation) return;
  const current = activeConfirmation;
  activeConfirmation = null;
  emitChange();
  current.resolve(confirmed);
}

export function isMoveConfirmationHostMounted(): boolean {
  return mountedHosts > 0;
}

export function cancelMoveConfirmation(): void {
  settleActiveConfirmation(false);
}

export function requestMoveConfirmation(
  request: MoveConfirmationRequest,
): Promise<boolean> {
  if (mountedHosts <= 0) return Promise.resolve(false);
  settleActiveConfirmation(false);
  return new Promise<boolean>((resolve) => {
    activeConfirmation = { ...request, resolve };
    emitChange();
  });
}

function displayNodeName(node: MoveSelectionAffectedNode): string {
  return node.label.trim() || node.nodeId;
}

export function MoveConfirmationModal() {
  const { t } = useTranslation();
  const confirmRef = useRef<HTMLButtonElement>(null);
  const current = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const liveCanvasId = useCanvasStore((state) => state.canvasId);
  const isStudio = usePanelStore((state) => state.isStudio);
  const liveWorkspaceId = useWorkspaceStore((state) => state.workspaceId);

  useEffect(() => {
    mountedHosts += 1;
    return () => {
      mountedHosts = Math.max(0, mountedHosts - 1);
      if (mountedHosts === 0) settleActiveConfirmation(false);
    };
  }, []);

  useEffect(() => {
    if (!current) return;
    if (
      (!isStudio && liveCanvasId !== current.canvasId) ||
      liveWorkspaceId !== current.workspaceId
    ) {
      settleActiveConfirmation(false);
    }
  }, [current, isStudio, liveCanvasId, liveWorkspaceId]);

  if (!current) return null;

  const { details, destinationTitle } = current;

  return (
    <Modal
      isOpen
      title={t('moveSelection.confirmDialog.title')}
      description={t('moveSelection.confirmDialog.description', {
        destination: destinationTitle,
      })}
      initialFocusRef={confirmRef}
      onClose={() => settleActiveConfirmation(false)}
      className="w-[28rem]"
      footer={
        <>
          <Button
            variant="outline"
            tone="neutral"
            onClick={() => settleActiveConfirmation(false)}
          >
            {t('moveSelection.confirmDialog.cancel')}
          </Button>
          <Button
            ref={confirmRef}
            variant="solid"
            tone="neutral"
            onClick={() => settleActiveConfirmation(true)}
          >
            {t('moveSelection.confirmDialog.confirm')}
          </Button>
        </>
      }
    >
      <div className="mt-3 flex flex-col gap-3 text-sm">
        {details.pendingChanges && (
          <div className="border-edge-default bg-bg-default rounded-md border p-3">
            <p className="text-fg-default font-medium">
              {t('moveSelection.confirmDialog.pendingChangesTitle', {
                count: details.pendingChanges.changeCount,
              })}
            </p>
            <p className="text-fg-muted mt-1 text-xs">
              {t('moveSelection.confirmDialog.pendingChangesDescription')}
            </p>
            <ul className="text-fg-default mt-2 list-inside list-disc space-y-0.5 text-xs">
              {details.pendingChanges.affectedNodes.map((node) => (
                <li key={node.nodeId} className="truncate">
                  {displayNodeName(node)}
                </li>
              ))}
            </ul>
          </div>
        )}

        {details.linkedPdfNotes && details.linkedPdfNotes.length > 0 && (
          <div className="border-edge-default bg-bg-default rounded-md border p-3">
            <p className="text-fg-default font-medium">
              {t('moveSelection.confirmDialog.linkedPdfTitle')}
            </p>
            <p className="text-fg-muted mt-1 text-xs">
              {t('moveSelection.confirmDialog.linkedPdfDescription')}
            </p>
            <ul className="text-fg-default mt-2 list-inside list-disc space-y-0.5 text-xs">
              {details.linkedPdfNotes.map((pair) => (
                <li
                  key={`${pair.noteNode.nodeId}:${pair.pdfNode.nodeId}`}
                  className="truncate"
                >
                  {t('moveSelection.confirmDialog.linkedPdfItem', {
                    note: displayNodeName(pair.noteNode),
                    pdf: displayNodeName(pair.pdfNode),
                  })}
                </li>
              ))}
            </ul>
          </div>
        )}

        {details.missingArtifacts && (
          <div className="border-edge-default bg-bg-default rounded-md border p-3">
            <p className="text-fg-default font-medium">
              {t('moveSelection.confirmDialog.missingArtifactsTitle')}
            </p>
            <p className="text-fg-muted mt-1 text-xs">
              {t('moveSelection.confirmDialog.missingArtifactsDescription')}
            </p>
            <ul className="text-fg-default mt-2 list-inside list-disc space-y-0.5 text-xs">
              {details.missingArtifacts.affectedNodes.map((node) => (
                <li key={node.nodeId} className="truncate">
                  {displayNodeName(node)}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </Modal>
  );
}
