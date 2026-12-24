// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { Pin, Plus, X } from 'lucide-react';
import { memo, useId, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { createStore, useStore, type StoreApi } from 'zustand';

import { resolveArtifactUrl } from '@/api/artifact';
import { Button } from '@/components/Common/Button';
import { Modal } from '@/components/Common/Modal';
import { toast } from '@/components/Common/Toast';
import { Tooltip } from '@/components/Common/Tooltip';
import { PreviewImage } from '@/components/Nodes/image/ImagePreview';
import { NodeRef } from '@/components/Nodes/NodeRef/NodeRef';
import { useChatSession } from '@/hooks/useChatSession';
import useCanvasStore from '@/store/canvasStore';
import {
  selectThreadPendingAttachments,
  selectThreadExcludeCanvasSelection,
  useChatStore,
} from '@/store/chatStore';
import { useGesturePreviewStore } from '@/store/gesturePreviewStore';
import { usePanelStore } from '@/store/panelStore';
import { useSpaceNodes } from '@/store/spaceDocumentStore';
import { useWorkspaceStore } from '@/store/workspaceStore';
import { buildSpaceNodeChatAttachment } from '@/utils/io/crossSpaceAttachment';

import type { DraftAttachment } from '@/store/chatStore';
import type { WireSelectionNode } from '@huabu/shared';

type RetryUpload = (file: File, attachment: DraftAttachment) => void;

const chipSurfaceClassName =
  'bg-hover text-fg-muted group-focus-within/composer:bg-info-bg group-focus-within/composer:text-info-fg transition-colors';
const chipActionClassName =
  'text-inherit group-focus-within/composer:enabled:hover:bg-info-bg-hover [&_svg]:h-3 [&_svg]:w-3';
const candidateActionClassName =
  'group-focus-within/composer:border-info group-focus-within/composer:text-info-fg h-6 max-w-full justify-start gap-1 border-dashed bg-transparent px-1.5 py-0 enabled:hover:bg-transparent [&_svg]:h-3 [&_svg]:w-3';

// Keep the same layer through confirmation so the last gap closes before it fades.
const confirmed = createStore<number | null>(() => 1);

function UploadFill({
  progress,
  label,
}: {
  progress?: StoreApi<number | null>;
  label: string;
}) {
  const fraction = useStore(progress ?? confirmed);
  // Sending the last byte doesn't mean the server accepted the artifact.
  const measured = fraction !== null && fraction < 1;
  return (
    <span
      role={progress ? 'progressbar' : undefined}
      aria-label={progress ? label : undefined}
      aria-valuenow={measured ? Math.floor(fraction * 100) : undefined}
      className={`pointer-events-none absolute inset-0 -z-10 overflow-hidden rounded-[inherit] ${progress ? '' : 'opacity-0 motion-safe:transition-opacity motion-safe:delay-200'}`}
    >
      <span
        className={`bg-edge-default absolute inset-y-0 left-0 origin-left motion-safe:transition-[transform,right] motion-safe:duration-200 motion-safe:ease-out ${progress ? 'right-1' : 'right-0'}`}
        style={{ transform: `scaleX(${fraction ?? 0})` }}
      />
      {fraction === null ? (
        <span className="bg-edge-default absolute inset-y-0 left-0 w-2/5 motion-safe:animate-[upload-sweep_1.4s_ease-in-out_infinite]" />
      ) : null}
    </span>
  );
}

function AttachmentSource({
  attachment,
  canvasId,
  onPin,
  onRemove,
  onRetry,
  onPreview,
}: {
  attachment: DraftAttachment;
  canvasId: string | null;
  onPin?: () => void;
  onRemove: () => void;
  onRetry?: RetryUpload;
  onPreview?: (src: string | File, label: string) => void;
}) {
  const { t } = useTranslation();
  const isExcerpt = attachment.source === 'excerpt' && !!attachment.content;
  const preview = isExcerpt
    ? attachment.content
    : attachment.label || attachment.filename || attachment.content;
  const previewText = preview || t('chat.attachmentFallbackFile');
  const tooltipText = attachment.content || previewText;
  const { upload } = attachment;
  const progress = upload?.progress;
  const failed = progress === null;
  const image =
    attachment.type === 'image'
      ? (upload?.file ??
        (attachment.url &&
          resolveArtifactUrl(
            attachment.url,
            attachment.originCanvasId ?? canvasId ?? undefined,
          )))
      : undefined;
  const previewContent = (
    <>
      {image ? (
        <PreviewImage
          src={image}
          alt={attachment.label ?? t('chat.attachedImageAlt')}
          className="h-4 w-4 shrink-0 rounded object-contain"
        />
      ) : null}
      {!failed || !image ? (
        <span className="max-w-32 min-w-0 truncate text-xs">{previewText}</span>
      ) : null}
    </>
  );

  return (
    <div
      data-context-attachment
      className={`${attachment.source === 'upload' ? 'bg-hover text-fg-default' : chipSurfaceClassName} relative isolate flex h-6 max-w-40 min-w-0 shrink-0 items-center rounded-md`}
    >
      {attachment.source === 'upload' && !failed ? (
        <UploadFill
          progress={progress}
          label={t('node.uploadingFile', { name: previewText })}
        />
      ) : null}
      {!onPin ? (
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          title={t('chat.removeAttachment')}
          tooltipWrapperClassName="shrink-0"
          className={chipActionClassName}
          onClick={onRemove}
        >
          <X />
        </Button>
      ) : null}
      <Tooltip
        wrapperClassName="min-w-0"
        content={
          <div className="flex max-w-80 flex-col gap-1">
            {attachment.originNodeId ? (
              <div className="flex items-center gap-1">
                <span>{t('chat.attachmentSource')}</span>
                <span className="[&_[role=button]]:text-fg-inverse [&_[role=button]]:border-fg-inverse/30">
                  <NodeRef
                    nodeId={attachment.originNodeId}
                    canvasId={attachment.originCanvasId}
                  />
                </span>
              </div>
            ) : null}
            <span className="break-words whitespace-pre-wrap">
              {tooltipText.length > 240
                ? `${tooltipText.slice(0, 240)}…`
                : tooltipText}
            </span>
            {isExcerpt ? (
              <span className="opacity-70">
                {t(
                  onPin ? 'chat.lockSelectionAttachment' : 'chat.pinnedExcerpt',
                )}
              </span>
            ) : null}
          </div>
        }
      >
        {onPin ? (
          <Button
            variant="ghost"
            size="sm"
            aria-label={t('chat.lockSelectionAttachment')}
            className={`${chipActionClassName} h-6 max-w-full min-w-0 justify-start gap-1 px-1.5 py-0`}
            onClick={onPin}
          >
            <Pin aria-hidden className="rotate-45" />
            {previewContent}
          </Button>
        ) : image && onPreview ? (
          <Button
            variant="ghost"
            size="sm"
            aria-label={t('chat.previewImage', { name: previewText })}
            className={`${chipActionClassName} h-6 max-w-full min-w-0 gap-1 px-1 py-0`}
            onClick={() => onPreview(image, previewText)}
          >
            {previewContent}
          </Button>
        ) : (
          <div
            // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
            tabIndex={0}
            aria-label={previewText}
            className="focus-visible:outline-info flex h-6 min-w-0 items-center gap-1 rounded-sm pr-1.5 focus-visible:outline-1"
          >
            {previewContent}
          </div>
        )}
      </Tooltip>
      {failed && upload && onRetry ? (
        <Button
          variant="ghost"
          size="sm"
          tone="danger"
          title={t('node.uploadFailed')}
          className="h-6 shrink-0 px-1 py-0 text-xs"
          onClick={() => onRetry(upload.file, attachment)}
        >
          {t('node.retryUpload')}
        </Button>
      ) : null}
    </div>
  );
}

export const ChatContextSources = memo(function ChatContextSources({
  adjacentNodeSourceId,
  adjacentNodeSourceCanvasId,
  onCommit,
  onActionComplete,
  onRetry,
}: {
  onRetry?: RetryUpload;
  adjacentNodeSourceId?: string;
  adjacentNodeSourceCanvasId?: string;
  onCommit?: () => void;
  onActionComplete?: () => void;
}) {
  const { t } = useTranslation();
  const previewTitleId = useId();
  const [preview, setPreview] = useState<{
    src: string | File;
    label: string;
  } | null>(null);
  const closePreview = () => {
    setPreview(null);
    // Restore the caret after the modal releases its focus trap.
    if (onActionComplete) requestAnimationFrame(onActionComplete);
  };
  const {
    threadId,
    ownerCanvasId: canvasId,
    conversationView,
  } = useChatSession();
  const nodes = useCanvasStore((s) => s.nodes);
  const activeCanvasId = useCanvasStore((s) => s.canvasId);
  const getAgentChatContext = useCanvasStore((s) => s.getAgentChatContext);
  const strokeSelection = useGesturePreviewStore(
    (s) => s.sketchStrokeSelection,
  );
  const pendingAttachments = useChatStore((s) =>
    selectThreadPendingAttachments(s, threadId),
  );
  const excludeCanvasSelection = useChatStore((s) =>
    selectThreadExcludeCanvasSelection(s, threadId),
  );
  const setExcludeCanvasSelection = useChatStore(
    (s) => s.setExcludeCanvasSelection,
  );
  const selectionAttachment = useChatStore((s) =>
    activeCanvasId === canvasId ? s.selectionAttachment : null,
  );
  const addPendingAttachment = useChatStore((s) => s.addPendingAttachment);
  const removePendingAttachment = useChatStore(
    (s) => s.removePendingAttachment,
  );
  const setSelectionAttachment = useChatStore((s) => s.setSelectionAttachment);
  const isStudio = usePanelStore((s) => s.isStudio);
  const anchorNodeId = conversationView?.conversationOwner.nodeId;
  const selectedNodes = useMemo(() => {
    if (isStudio || activeCanvasId !== canvasId) return [];
    const context = getAgentChatContext({
      nodeIds: nodes.filter((node) => node.selected).map((node) => node.id),
      strokeSelection,
      excludeNodeIds: anchorNodeId ? [anchorNodeId] : [],
    });
    const unique = new Map<string, WireSelectionNode>();
    const visit = (selection: WireSelectionNode[]) => {
      for (const node of selection) {
        unique.set(node.id, node);
        if (node.children) visit(node.children);
      }
    };
    visit(context.selectedNodes);
    return [...unique.values()];
  }, [
    activeCanvasId,
    canvasId,
    getAgentChatContext,
    isStudio,
    nodes,
    strokeSelection,
    anchorNodeId,
  ]);
  const effectiveAdjacentCanvasId = adjacentNodeSourceCanvasId || canvasId;
  const adjacentSpaceNodes = useSpaceNodes(
    adjacentNodeSourceId ? effectiveAdjacentCanvasId : null,
  );
  const adjacentSpaceTitle = useWorkspaceStore((s) =>
    effectiveAdjacentCanvasId ? s.spaceTitles[effectiveAdjacentCanvasId] : null,
  );
  const adjacentNode = useMemo(() => {
    if (!adjacentNodeSourceId || !effectiveAdjacentCanvasId) return undefined;
    if (adjacentSpaceNodes.length > 0) {
      return adjacentSpaceNodes.find(
        (node) => node.id === adjacentNodeSourceId,
      );
    }
    return effectiveAdjacentCanvasId === activeCanvasId
      ? nodes.find((node) => node.id === adjacentNodeSourceId)
      : undefined;
  }, [
    activeCanvasId,
    adjacentNodeSourceId,
    adjacentSpaceNodes,
    effectiveAdjacentCanvasId,
    nodes,
  ]);
  const isCrossSpaceAdjacent = Boolean(
    effectiveAdjacentCanvasId &&
    canvasId &&
    effectiveAdjacentCanvasId !== canvasId,
  );
  const baseAdjacentLabel =
    typeof adjacentNode?.data.label === 'string' && adjacentNode.data.label
      ? adjacentNode.data.label
      : t('node.untitled');
  const adjacentNodeLabel =
    isCrossSpaceAdjacent && adjacentSpaceTitle?.trim()
      ? `${baseAdjacentLabel} (${adjacentSpaceTitle.trim()})`
      : baseAdjacentLabel;
  const showCandidate =
    adjacentNode &&
    (isCrossSpaceAdjacent ||
      excludeCanvasSelection ||
      !selectedNodes.some((node) => node.id === adjacentNode.id)) &&
    !pendingAttachments.some((attachment) => {
      const attCanvasId = attachment.originCanvasId || canvasId;
      return (
        attachment.originNodeId === adjacentNode.id &&
        attCanvasId === effectiveAdjacentCanvasId &&
        (isCrossSpaceAdjacent || (!attachment.content && !attachment.url))
      );
    });
  const hasAttachments = !!selectionAttachment || pendingAttachments.length > 0;
  const hasIncludedSources = hasAttachments || selectedNodes.length > 0;
  if (!hasIncludedSources && !showCandidate) return null;

  return (
    <div
      data-chat-context-sources
      className="mb-2.5 flex min-w-0 flex-wrap items-center gap-1"
    >
      {hasAttachments ? (
        <div
          role="group"
          aria-label={t('chat.includedWithMessage')}
          className="contents"
        >
          {selectionAttachment ? (
            <AttachmentSource
              attachment={selectionAttachment}
              canvasId={canvasId}
              onPin={() => {
                addPendingAttachment(threadId, { ...selectionAttachment });
                setSelectionAttachment(null);
                onCommit?.();
                onActionComplete?.();
              }}
              onRemove={() => setSelectionAttachment(null)}
            />
          ) : null}
          {pendingAttachments.map((attachment, index) => (
            <AttachmentSource
              key={index}
              attachment={attachment}
              canvasId={canvasId}
              onRetry={onRetry}
              onPreview={(src, label) => setPreview({ src, label })}
              onRemove={() => {
                removePendingAttachment(threadId, index);
                onCommit?.();
                onActionComplete?.();
              }}
            />
          ))}
          {preview ? (
            <Modal
              isOpen
              onClose={closePreview}
              labelledBy={previewTitleId}
              className="h-[80dvh] w-[90vw] rounded-xl px-10 py-3 portrait:px-3 portrait:py-10"
            >
              <span id={previewTitleId} hidden>
                {preview.label}
              </span>
              <Button
                variant="ghost"
                shape="pill"
                iconOnly
                tooltipWrapperClassName="absolute top-2 right-2"
                title={t('actions.close')}
                onClick={closePreview}
              >
                <X />
              </Button>
              <PreviewImage
                src={preview.src}
                alt={preview.label}
                className="h-full w-full object-contain"
              />
            </Modal>
          ) : null}
        </div>
      ) : null}
      {showCandidate ? (
        <Button
          variant="outline"
          size="sm"
          title={t('chat.addNodeSource', { name: adjacentNodeLabel })}
          aria-label={t('chat.addNodeSource', { name: adjacentNodeLabel })}
          tooltipWrapperClassName="max-w-40 min-w-0"
          className={candidateActionClassName}
          onClick={async () => {
            try {
              addPendingAttachment(
                threadId,
                isCrossSpaceAdjacent
                  ? await buildSpaceNodeChatAttachment(
                      adjacentNode,
                      effectiveAdjacentCanvasId,
                      canvasId,
                    )
                  : {
                      type: 'text',
                      source: 'selection',
                      originNodeId: adjacentNode.id,
                      label: adjacentNodeLabel,
                    },
              );
              onCommit?.();
              onActionComplete?.();
            } catch (error) {
              toast(error instanceof Error ? error.message : String(error), {
                tone: 'danger',
              });
            }
          }}
        >
          <Plus aria-hidden />
          <span className="max-w-32 truncate">{adjacentNodeLabel}</span>
        </Button>
      ) : null}
      {selectedNodes.length > 0 ? (
        excludeCanvasSelection ? (
          <Button
            data-context-selection
            variant="outline"
            size="sm"
            title={t('chat.restoreSelectedNodes')}
            aria-label={t('chat.restoreSelectedNodes')}
            tooltipWrapperClassName="max-w-40 min-w-0"
            className={candidateActionClassName}
            onClick={() => {
              setExcludeCanvasSelection(threadId, false);
              onActionComplete?.();
            }}
          >
            <Plus aria-hidden />
            <span className="max-w-32 truncate">
              {t('chat.selectedNodes', { count: selectedNodes.length })}
            </span>
          </Button>
        ) : (
          <div
            data-context-selection
            className={`${chipSurfaceClassName} inline-flex h-6 max-w-40 min-w-0 items-center rounded-md`}
          >
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              title={t('chat.excludeSelectedNodes')}
              tooltipWrapperClassName="shrink-0"
              className={chipActionClassName}
              onClick={() => {
                setExcludeCanvasSelection(threadId, true);
                onActionComplete?.();
              }}
            >
              <X aria-hidden />
            </Button>
            <Tooltip
              wrapperClassName="inline-flex min-w-0"
              content={
                <div className="flex max-w-80 flex-col gap-0.5">
                  {selectedNodes.map((node) => (
                    <span key={node.id} className="truncate">
                      {node.label || node.type || t('node.untitled')}
                    </span>
                  ))}
                </div>
              }
            >
              <span
                // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
                tabIndex={0}
                aria-label={t('chat.selectedSourcesLabel', {
                  count: selectedNodes.length,
                  sources: selectedNodes
                    .map((node) => node.label || node.type)
                    .join(', '),
                })}
                className="inline-flex h-6 max-w-full items-center rounded-sm pr-1.5 text-xs whitespace-nowrap"
              >
                <span className="truncate">
                  {t('chat.selectedNodes', { count: selectedNodes.length })}
                </span>
              </span>
            </Tooltip>
          </div>
        )
      ) : null}
    </div>
  );
});
