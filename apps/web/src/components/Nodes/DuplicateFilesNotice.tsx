// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { FolderOpen, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { NodeNotice } from './NodeNotice';

/**
 * Shown over a node when more than one file on disk claims its id. Writes
 * are refused until the extra file is gone, so the notice covers the body
 * and offers the two steps of the fix: open the folder, then refresh. There
 * is no Remove action: the node is fine, the duplicate file is the problem.
 */
export function DuplicateFilesNotice({
  name,
  files,
  onOpenFolder,
  onRefresh,
}: {
  name?: string;
  /** The colliding file names, listed in the status line's tooltip. */
  files: string[];
  onOpenFolder: () => void;
  onRefresh: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="absolute inset-0 z-20 overflow-hidden rounded-md">
      <NodeNotice
        name={name}
        status={t('node.duplicateFiles')}
        detail={[t('node.duplicateFilesDescription'), ...files].join('\n')}
        actions={[
          {
            label: t('node.openDuplicateFolder'),
            icon: FolderOpen,
            onClick: onOpenFolder,
          },
          {
            label: t('node.refreshDuplicate'),
            icon: RefreshCw,
            onClick: onRefresh,
          },
        ]}
      />
    </div>
  );
}
