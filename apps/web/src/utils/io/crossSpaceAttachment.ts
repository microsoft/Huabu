// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { resolveArtifactUrl } from '@/api/artifact';
import { getNodeContent } from '@/api/canvas';
import { getSpaceSnapshot } from '@/store/spaceDocumentStore';
import { useWorkspaceStore } from '@/store/workspaceStore';

import { nodesToPlainText } from './nodeToPlainText';

import type { ChatAttachment } from '@huabu/shared';
import type { Node } from '@xyflow/react';

function readNodeString(node: Node, key: string): string {
  const value = (node.data as Record<string, unknown> | undefined)?.[key];
  return typeof value === 'string' ? value.trim() : '';
}

function resolveNodeLabel(node: Node, spaceTitle?: string | null): string {
  const rawLabel = readNodeString(node, 'label');
  const base = rawLabel || node.id.slice(0, 8);
  const trimmedSpace = spaceTitle?.trim();
  return trimmedSpace ? `${base} (${trimmedSpace})` : base;
}

function resolveSpaceTitle(canvasId: string): string | null {
  const wsTitle = useWorkspaceStore.getState().spaceTitles[canvasId]?.trim();
  if (wsTitle) return wsTitle;
  return getSpaceSnapshot(canvasId).title?.trim() || null;
}

/**
 * Build a `ChatAttachment` referencing `node` from `sourceCanvasId` for a
 * conversation owned by `targetCanvasId`.
 *
 * - Same-Space (`sourceCanvasId === targetCanvasId`): emits a lightweight
 *   `originNodeId` reference so the server renders `<attachment type="node" origin="..." />`
 *   and the Agent can inspect surrounding context in its own Space.
 * - Cross-Space (`sourceCanvasId !== targetCanvasId`): snapshots the node's
 *   textual content or canvas-scoped artifact URL onto the attachment with
 *   `originCanvasId: sourceCanvasId` so the server and Agent receive self-contained
 *   content without crossing the conversation's RFS Space boundary, while UI
 *   chips still jump directly to `sourceCanvasId`.
 */
export async function buildSpaceNodeChatAttachment(
  node: Node,
  sourceCanvasId: string,
  targetCanvasId: string,
): Promise<ChatAttachment> {
  const rawLabel = readNodeString(node, 'label') || node.id.slice(0, 8);
  if (!sourceCanvasId || sourceCanvasId === targetCanvasId) {
    return {
      type: 'text',
      source: 'selection',
      originNodeId: node.id,
      label: rawLabel,
    };
  }

  const spaceTitle = resolveSpaceTitle(sourceCanvasId);
  const label = resolveNodeLabel(node, spaceTitle);
  const src = readNodeString(node, 'src');

  if (node.type === 'image' && src) {
    return {
      type: 'image',
      source: 'selection',
      originCanvasId: sourceCanvasId,
      originNodeId: node.id,
      url: resolveArtifactUrl(src, sourceCanvasId),
      label,
    };
  }

  if (node.type === 'pdf' && src) {
    let content = readNodeString(node, 'content');
    if (!content) {
      const persisted = await getNodeContent(sourceCanvasId, node.id);
      content = persisted?.contentMissing
        ? ''
        : (persisted?.content.trim() ?? '');
      if (!content) {
        throw new Error(`Failed to load PDF text for "${rawLabel}".`);
      }
    }
    return {
      type: 'pdf',
      source: 'selection',
      originCanvasId: sourceCanvasId,
      originNodeId: node.id,
      url: resolveArtifactUrl(src, sourceCanvasId),
      content,
      label,
    };
  }

  if (node.type === 'web') {
    const content = readNodeString(node, 'content');
    return {
      type: 'web',
      source: 'selection',
      originCanvasId: sourceCanvasId,
      originNodeId: node.id,
      ...(src ? { url: src } : {}),
      ...(content ? { content } : {}),
      label,
    };
  }

  if (node.type === 'fileReference') {
    const rawRef = (node.data as Record<string, unknown> | undefined)
      ?.fileReference;
    const refObj =
      rawRef && typeof rawRef === 'object'
        ? (rawRef as Record<string, unknown>)
        : undefined;
    const path =
      (typeof refObj?.path === 'string' ? refObj.path.trim() : '') ||
      readNodeString(node, 'path');
    const agentletId =
      typeof refObj?.agentletId === 'string' ? refObj.agentletId.trim() : '';
    const deviceName =
      typeof refObj?.deviceName === 'string' ? refObj.deviceName.trim() : '';
    const deviceLabel =
      deviceName && agentletId && deviceName !== agentletId
        ? `${deviceName} (${agentletId})`
        : deviceName || agentletId;
    const content = readNodeString(node, 'content');
    const body =
      content ||
      (path
        ? deviceLabel
          ? `[File Reference (${deviceLabel}): ${path}]`
          : `[File Reference: ${path}]`
        : `[Node: ${rawLabel}]`);
    return {
      type: 'text',
      source: 'selection',
      originCanvasId: sourceCanvasId,
      originNodeId: node.id,
      content: body,
      label,
    };
  }

  const content = readNodeString(node, 'content');
  const plainText = content
    ? ''
    : nodesToPlainText([
        {
          type: node.type,
          data: (node.data ?? {}) as Record<string, unknown>,
        },
      ]);
  const fallbackContent =
    content || plainText || `[${node.type ?? 'node'}: ${rawLabel}]`;

  return {
    type: 'text',
    source: 'selection',
    originCanvasId: sourceCanvasId,
    originNodeId: node.id,
    content: fallbackContent,
    label,
  };
}
