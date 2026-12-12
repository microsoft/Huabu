// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { RefreshCw, Trash2 } from 'lucide-react';
import { memo } from 'react';
import { useTranslation } from 'react-i18next';

import { Loading } from '@/components/Common/Loading';
import { nodeMetricsForSize } from '@/components/Nodes/design/nodeDesign';
import { NodeNotice } from '@/components/Nodes/NodeNotice';
import { getNodeIcon } from '@/config/nodeIcons';
import { useImportPlaceholderStore } from '@/store/importPlaceholderStore';

import type { ImportPlaceholderNodeType } from './importPlaceholderNodes';
import type { NodeProps } from '@xyflow/react';

/**
 * A card for a file that is still uploading into this Space, drawn as a
 * React Flow node so it is selected and dragged exactly like one. It has no
 * `NodeWrapper`: no toolbar, resize grips or ports, which need a stored node.
 */
export const ImportPlaceholderNode = memo(function ImportPlaceholderNode({
  data: item,
}: NodeProps<ImportPlaceholderNodeType>) {
  const { t } = useTranslation();
  const remove = useImportPlaceholderStore((s) => s.remove);
  const uploadingImage = !item.error && item.previewUrl;
  return (
    <div
      data-import-placeholder={item.error ? 'failed' : 'uploading'}
      data-canvas-grounding-exclude
      role="status"
      className="bg-surface border-edge-default h-full w-full overflow-hidden border"
      style={{
        borderRadius: nodeMetricsForSize(item.width, item.height).radius,
      }}
    >
      {uploadingImage ? (
        // An image is its own best placeholder: the picture as it will
        // look, with a spinner over it until the upload finishes.
        <>
          <img
            src={item.previewUrl}
            alt=""
            draggable={false}
            className="h-full w-full object-cover"
          />
          <span className="bg-inverse/30 text-fg-inverse absolute top-1/2 left-1/2 flex -translate-x-1/2 -translate-y-1/2 rounded-full p-2">
            <Loading layout="inline" size="sm" />
          </span>
          <span className="sr-only">
            {t('node.uploadingFile', { name: item.name })}
          </span>
        </>
      ) : item.error ? (
        <NodeNotice
          name={item.name}
          status={t('node.uploadFailed')}
          detail={item.error}
          actions={[
            {
              label: t('node.retryUpload'),
              icon: RefreshCw,
              onClick: () => item.retry?.(),
            },
            {
              label: t('node.removeUpload'),
              icon: Trash2,
              onClick: () => remove(item.id),
            },
          ]}
        />
      ) : (
        <NodeNotice
          name={item.name}
          status={item.status ?? t('node.uploading')}
          busyIcon={getNodeIcon(item.nodeType)}
        />
      )}
    </div>
  );
});
