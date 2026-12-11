// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useTranslation } from 'react-i18next';

import { Button } from '@/components/Common/Button';
import {
  closePreviewFile,
  openFileReference,
} from '@/store/previewWorkspace/actions';
import { deviceFileName } from '@/utils/deviceFile';

import type { FileReference } from '@huabu/shared';
import type { ReactNode } from 'react';

export interface DeviceFilePreviewHeaderProps {
  reference: FileReference;
  /** Present when backed by a Space fileReference node; omitted for node-free file tabs. */
  nodeId?: string;
  canWrite: boolean;
  canvasId: string | null | undefined;
  downloading: boolean;
  refreshDisabled: boolean;
  onAddToSpaceError: (message: string) => void;
  onDownload: () => void;
  onRefresh: () => void;
  /** Format-specific controls rendered before Add to Space / Download / Refresh. */
  children?: ReactNode;
}

export function DeviceFilePreviewHeader({
  reference,
  nodeId,
  canWrite,
  canvasId,
  downloading,
  refreshDisabled,
  onAddToSpaceError,
  onDownload,
  onRefresh,
  children,
}: DeviceFilePreviewHeaderProps) {
  const { t } = useTranslation();
  const displayPath = `${reference.deviceName ?? reference.agentletId} · ${reference.path}`;

  return (
    <div
      data-search-exclude
      data-device-file-header=""
      className="border-edge-default flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1.5 border-b px-2.5 py-1.5 text-xs"
    >
      <span
        data-device-file-path=""
        title={displayPath}
        className="text-fg-muted min-w-0 grow basis-60 wrap-anywhere select-text"
      >
        {displayPath}
      </span>
      <div
        data-device-file-actions=""
        className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-1 [&_button]:shrink-0 [&_button]:whitespace-nowrap"
      >
        {children}
        {nodeId || !canWrite || !canvasId ? null : (
          // Opened straight from the file browser: nothing is in the Space yet.
          // Adding a reference hands this Preview over to the new fileReference node.
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              try {
                openFileReference(
                  canvasId,
                  reference,
                  deviceFileName(reference.path),
                );
                closePreviewFile(reference, canvasId);
              } catch (failure) {
                onAddToSpaceError(
                  failure instanceof Error
                    ? failure.message
                    : t('files.creationFailed'),
                );
              }
            }}
          >
            {t('files.addToSpace')}
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          disabled={downloading}
          onClick={onDownload}
        >
          {downloading ? t('files.downloading') : t('files.download')}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={refreshDisabled}
          onClick={onRefresh}
        >
          {t('files.refresh')}
        </Button>
      </div>
    </div>
  );
}
