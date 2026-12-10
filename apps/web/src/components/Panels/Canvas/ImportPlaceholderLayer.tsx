// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { ViewportPortal } from '@xyflow/react';
import { RefreshCw, Trash2 } from 'lucide-react';
import { memo } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/components/Common/cn';
import { Loading } from '@/components/Common/Loading';
import { nodeMetricsForSize } from '@/components/Nodes/design/nodeDesign';
import { NodeNotice } from '@/components/Nodes/NodeNotice';
import { getNodeIcon } from '@/config/nodeIcons';
import {
  useImportPlaceholderStore,
  type ImportPlaceholder,
} from '@/store/importPlaceholderStore';

/** Above every node, so a card dropped onto a frame is not hidden by it. */
const PLACEHOLDER_Z_INDEX = 2_000_000_000;

function ImportPlaceholderCard({ item }: { item: ImportPlaceholder }) {
  const { t } = useTranslation();
  const remove = useImportPlaceholderStore((s) => s.remove);
  const uploadingImage = !item.error && item.previewUrl;
  return (
    <div
      data-import-placeholder={item.error ? 'failed' : 'uploading'}
      role="status"
      // The viewport ignores the pointer; only a failed card needs it, for
      // its actions. An uploading card lets a pan or a click pass through.
      className={cn(
        'bg-surface border-edge-default nodrag nopan absolute overflow-hidden border',
        item.error && 'pointer-events-auto',
      )}
      style={{
        left: item.x,
        top: item.y,
        width: item.width,
        height: item.height,
        borderRadius: nodeMetricsForSize(item.width, item.height).radius,
        zIndex: PLACEHOLDER_Z_INDEX,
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
          status={t('node.uploading')}
          busyIcon={getNodeIcon(item.nodeType)}
        />
      )}
    </div>
  );
}

/** Cards for files that are still uploading into this Space. */
export const ImportPlaceholderLayer = memo(function ImportPlaceholderLayer({
  canvasId,
}: {
  canvasId: string | undefined;
}) {
  const placeholders = useImportPlaceholderStore((s) => s.placeholders);
  const visible = placeholders.filter((item) => item.canvasId === canvasId);
  if (visible.length === 0) return null;
  return (
    <ViewportPortal>
      <div data-canvas-grounding-exclude className="contents">
        {visible.map((item) => (
          <ImportPlaceholderCard key={item.id} item={item} />
        ))}
      </div>
    </ViewportPortal>
  );
});
