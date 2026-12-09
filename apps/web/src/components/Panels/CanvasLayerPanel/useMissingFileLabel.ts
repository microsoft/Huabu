// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useTranslation } from 'react-i18next';

import { getMissingFileKind } from '@/components/Nodes/missingFile';

/**
 * The tooltip a node row shows when the file behind the node is missing, or
 * `undefined` when it is not. Shared by the Layers and Topics rows.
 */
export function useMissingFileLabel(
  data: Record<string, unknown>,
): string | undefined {
  const { t } = useTranslation();
  const kind = getMissingFileKind(data);
  return kind === 'sidecar'
    ? t('layers.nodeContentFileMissing')
    : kind === 'artifact'
      ? t('layers.nodeSourceFileMissing')
      : undefined;
}
