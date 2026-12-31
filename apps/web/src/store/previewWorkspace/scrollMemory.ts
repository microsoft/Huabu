// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import type { PreviewTarget } from './model';
import type { ChatMessage } from '../chatTypes';

export interface ChatViewportSnapshot {
  scrollTop: number;
  messageAnchor?: PreviewScrollPosition['messageAnchor'];
  firstMessageId?: string;
  tail?: ChatMessage;
  atBottom: boolean;
}

export interface PreviewScrollPosition {
  scrollTop: number;
  scrollHeaderHeight?: number;
  chatViewport?: ChatViewportSnapshot;
  pdfViewerMode?: 'built-in' | 'browser';
  pdfView?: {
    source: string;
    mode: 'width' | 'page' | 'custom';
    scale: number;
    scrollLeft: number;
    naturalWidth: number;
    aspectRatio: number;
  };
  messageAnchor?: {
    messageId: string;
    offsetTop: number;
    source?: {
      block: string;
      offsetTop: number;
      line?: string;
      lineTop?: number;
      prose?: { paragraph: number; offset: number; top: number };
    };
  };
}

const scrollPositionByViewKey = new Map<string, PreviewScrollPosition>();
const registrationByTarget = new Map<
  string,
  { canvasId?: string; scope: string; targetKey: string; viewKey: string }
>();
const referenceCountByViewKey = new Map<string, number>();

export function readPdfViewerMode(
  viewKey: string | undefined,
): PreviewScrollPosition['pdfViewerMode'] {
  return viewKey
    ? scrollPositionByViewKey.get(viewKey)?.pdfViewerMode
    : undefined;
}

export function rememberPdfViewerMode(
  viewKey: string | undefined,
  pdfViewerMode: NonNullable<PreviewScrollPosition['pdfViewerMode']>,
): void {
  if (!viewKey) return;
  const previous = scrollPositionByViewKey.get(viewKey);
  scrollPositionByViewKey.set(viewKey, {
    ...previous,
    scrollTop: previous?.scrollTop ?? 0,
    pdfViewerMode,
  });
}

export function readPdfPreviewView(
  viewKey: string | undefined,
): PreviewScrollPosition['pdfView'] {
  return viewKey ? scrollPositionByViewKey.get(viewKey)?.pdfView : undefined;
}

export function rememberPdfPreviewView(
  viewKey: string | undefined,
  pdfView: NonNullable<PreviewScrollPosition['pdfView']>,
): void {
  if (!viewKey) return;
  const previous = scrollPositionByViewKey.get(viewKey);
  scrollPositionByViewKey.set(viewKey, {
    ...previous,
    scrollTop: previous?.scrollTop ?? 0,
    pdfView,
  });
}

export function readMessageListScrollBookmark(
  viewKey: string | undefined,
): PreviewScrollPosition['messageAnchor'] {
  return viewKey
    ? scrollPositionByViewKey.get(viewKey)?.messageAnchor
    : undefined;
}

export function remapMessageListScrollAnchor(
  viewKey: string,
  aliases: ReadonlyMap<string, string>,
): void {
  if (!aliases.size) return;
  for (const [key, position] of scrollPositionByViewKey) {
    if (key !== viewKey && !key.startsWith(`${viewKey}\0`)) continue;
    const previous = position.messageAnchor;
    const messageId = previous && aliases.get(previous.messageId);
    if (!previous || !messageId) continue;
    scrollPositionByViewKey.set(key, {
      ...position,
      messageAnchor: { ...previous, messageId },
    });
  }
}

export function readChatViewport(
  viewKey: string | undefined,
): ChatViewportSnapshot | undefined {
  return viewKey
    ? scrollPositionByViewKey.get(viewKey)?.chatViewport
    : undefined;
}

export function rememberChatViewport(
  viewKey: string | undefined,
  snapshot: ChatViewportSnapshot,
): void {
  if (!viewKey) return;
  const previous = scrollPositionByViewKey.get(viewKey);
  scrollPositionByViewKey.set(viewKey, {
    ...previous,
    scrollTop: previous?.scrollTop ?? snapshot.scrollTop,
    chatViewport: snapshot,
  });
}

export function previewTargetKey(target: PreviewTarget): string {
  return JSON.stringify(
    target.kind === 'conversation'
      ? [target.kind, target.canvasId, target.nodeId, target.threadId]
      : target.kind === 'chat'
        ? [target.kind, target.canvasId, target.threadId]
        : target.kind === 'node'
          ? [target.kind, target.canvasId, target.nodeId]
          : target.kind === 'file'
            ? [target.kind, target.canvasId, target.agentletId, target.path]
            : [target.kind, target.canvasId, target.url],
  );
}

function addReference(viewKey: string): void {
  referenceCountByViewKey.set(
    viewKey,
    (referenceCountByViewKey.get(viewKey) ?? 0) + 1,
  );
}

function removeReference(viewKey: string): void {
  const next = (referenceCountByViewKey.get(viewKey) ?? 0) - 1;
  if (next > 0) {
    referenceCountByViewKey.set(viewKey, next);
    return;
  }
  referenceCountByViewKey.delete(viewKey);
  scrollPositionByViewKey.delete(viewKey);
}

export function messageListViewKey(
  ownerCanvasId: string,
  threadId: string,
  tabId?: string,
): string {
  const conversation = `chat:${ownerCanvasId}:${threadId}`;
  return tabId ? `${conversation}\0${tabId}` : conversation;
}

export function nodePreviewViewKey(canvasId: string, nodeId: string): string {
  return `node:${canvasId}:${nodeId}`;
}

export function readPreviewScrollPosition(
  viewKey: string | undefined,
  headerHeight?: number,
): number | undefined {
  const position = viewKey ? scrollPositionByViewKey.get(viewKey) : undefined;
  if (!position || headerHeight === undefined) return position?.scrollTop;
  const previousHeaderHeight = position.scrollHeaderHeight ?? 0;
  return position.scrollTop >= previousHeaderHeight
    ? position.scrollTop - previousHeaderHeight + headerHeight
    : Math.min(position.scrollTop, headerHeight);
}

export function rememberPreviewScrollPosition(
  viewKey: string | undefined,
  scrollTop: number,
  headerHeight = 0,
): void {
  if (!viewKey || !Number.isFinite(scrollTop)) return;
  const previous = scrollPositionByViewKey.get(viewKey);
  scrollPositionByViewKey.set(viewKey, {
    ...previous,
    scrollTop: Math.max(0, scrollTop),
    scrollHeaderHeight: headerHeight,
  });
}

function proseCharacter(
  element: HTMLElement,
  paragraph: number,
  offset: number,
) {
  const p = element.querySelectorAll('p')[paragraph];
  const node = p?.firstChild;
  if (!(node instanceof Text) || node !== p.lastChild || offset >= node.length)
    return;
  const range = document.createRange();
  range.setStart(node, offset);
  range.setEnd(node, offset + 1);
  return range.getBoundingClientRect();
}

function captureProse(element: HTMLElement, x: number, top: number) {
  const caret = document.caretPositionFromPoint?.(x, top + 72);
  const node = caret?.offsetNode;
  if (
    !caret ||
    !(node instanceof Text) ||
    !node.length ||
    !(node.parentElement instanceof HTMLParagraphElement) ||
    !element.contains(node)
  )
    return;
  const paragraph = Array.from(element.querySelectorAll('p')).indexOf(
    node.parentElement,
  );
  const offset = Math.min(caret.offset, node.length - 1);
  const bounds = proseCharacter(element, paragraph, offset);
  if (bounds?.height) return { paragraph, offset, top: bounds.top - top };
}

export function captureMessageListScrollAnchor(
  container: HTMLElement,
  granularity: 'message' | 'block' | 'line' = 'block',
): PreviewScrollPosition['messageAnchor'] {
  const containerTop = container.getBoundingClientRect().top;
  const anchor = Array.from(
    container.querySelectorAll<HTMLElement>('[data-chat-message-id]'),
  ).find((element) => element.getBoundingClientRect().bottom > containerTop);
  const messageId = anchor?.dataset.chatMessageId;
  if (!anchor || !messageId) return;
  const offsetTop = anchor.getBoundingClientRect().top - containerTop;
  if (granularity !== 'message' && offsetTop < 0) {
    for (const element of anchor.querySelectorAll<HTMLElement>(
      '[data-cv-block]',
    )) {
      const rect = element.getBoundingClientRect();
      if (rect.top > containerTop) break;
      const block = element.dataset.cvBlock;
      if (block && rect.bottom > containerTop) {
        const line =
          granularity === 'line'
            ? document
                .elementsFromPoint(rect.left + 32, containerTop + 72)
                .find(
                  (item) =>
                    item.matches('code [data-cv-line]') &&
                    element.contains(item),
                )
            : undefined;
        return {
          messageId,
          offsetTop,
          source: {
            block,
            offsetTop: rect.top - containerTop,
            ...(granularity === 'line' &&
              !line && {
                prose: captureProse(element, rect.left + 32, containerTop),
              }),
            ...(line && {
              line: line.getAttribute('data-cv-line') ?? undefined,
              lineTop: line.getBoundingClientRect().top - containerTop,
            }),
          },
        };
      }
    }
  }
  return { messageId, offsetTop };
}

export function messageAnchorDelta(
  row: HTMLElement,
  containerTop: number,
  saved: NonNullable<PreviewScrollPosition['messageAnchor']>,
  waitForMeasurement = false,
) {
  let target = row;
  let offset = saved.offsetTop;
  if (saved.source) {
    for (const element of row.querySelectorAll<HTMLElement>(
      '[data-cv-block]',
    )) {
      if (element.dataset.cvBlock === saved.source.block) {
        target = element;
        offset = saved.source.offsetTop;
        const prose = saved.source.prose;
        if (prose) {
          const bounds = proseCharacter(element, prose.paragraph, prose.offset);
          if (bounds?.height) return bounds.top - containerTop - prose.top;
        }
        if (saved.source.line && saved.source.lineTop !== undefined) {
          const line = element.querySelector<HTMLElement>(
            `[data-cv-line="${CSS.escape(saved.source.line)}"]`,
          );
          if (line) {
            target = line;
            offset = saved.source.lineTop;
          }
        }
        break;
      }
    }
  }
  const bounds = target.getBoundingClientRect();
  if (waitForMeasurement && bounds.height <= -offset) return 0;
  return bounds.top - containerTop - offset;
}

export function rememberMessageListScrollAnchor(
  container: HTMLElement,
  viewKey: string | undefined,
  nextAnchor = captureMessageListScrollAnchor(container),
): void {
  if (!viewKey) return;
  const existing = scrollPositionByViewKey.get(viewKey);
  if (!nextAnchor && existing?.messageAnchor) return;
  scrollPositionByViewKey.set(viewKey, {
    ...existing,
    scrollTop: Math.max(0, container.scrollTop),
    messageAnchor: nextAnchor,
  });
}

export function restorePreviewScrollPosition(
  container: HTMLElement,
  viewKey: string | undefined,
  position = viewKey ? scrollPositionByViewKey.get(viewKey) : undefined,
): boolean {
  if (!viewKey) return false;
  if (!position) return false;
  if (position.messageAnchor) {
    const anchor = Array.from(
      container.querySelectorAll<HTMLElement>('[data-chat-message-id]'),
    ).find(
      (element) =>
        element.dataset.chatMessageId === position.messageAnchor?.messageId,
    );
    if (!anchor) {
      scrollPositionByViewKey.delete(viewKey);
      return false;
    }
    const containerTop = container.getBoundingClientRect().top;
    container.scrollTop += messageAnchorDelta(
      anchor,
      containerTop,
      position.messageAnchor,
    );
    return true;
  }
  container.scrollTop = position.scrollTop;
  return true;
}

export function registerPreviewScrollTarget(
  target: PreviewTarget,
  viewKey: string,
  scope = target.canvasId ?? '',
): void {
  if (!viewKey) return;
  const targetKey = previewTargetKey(target);
  const key = JSON.stringify([scope, targetKey]);
  const previous = registrationByTarget.get(key);
  if (previous?.viewKey === viewKey) return;
  registrationByTarget.set(key, {
    canvasId: target.canvasId,
    scope,
    targetKey,
    viewKey,
  });
  addReference(viewKey);
  if (previous) removeReference(previous.viewKey);
}

export function reconcilePreviewScrollTargets(
  scope: string,
  registrations: ReadonlyArray<{
    target: PreviewTarget;
    viewKey: string;
  }>,
): void {
  const retainedTargetKeys = new Set<string>();
  for (const { target, viewKey } of registrations) {
    retainedTargetKeys.add(previewTargetKey(target));
    registerPreviewScrollTarget(target, viewKey, scope);
  }

  for (const [key, registration] of registrationByTarget) {
    if (
      registration.scope === scope &&
      !retainedTargetKeys.has(registration.targetKey)
    ) {
      registrationByTarget.delete(key);
      removeReference(registration.viewKey);
    }
  }
}

export function forgetPreviewScrollPosition(viewKey: string | undefined): void {
  if (!viewKey) return;
  for (const [key, registration] of registrationByTarget) {
    if (registration.viewKey !== viewKey) continue;
    registrationByTarget.delete(key);
    removeReference(viewKey);
  }
  scrollPositionByViewKey.delete(viewKey);
}

export function forgetPreviewScrollTarget(target: PreviewTarget): void {
  const targetKey = previewTargetKey(target);
  for (const [key, registration] of registrationByTarget) {
    if (registration.targetKey !== targetKey) continue;
    registrationByTarget.delete(key);
    removeReference(registration.viewKey);
  }
}

export function replacePreviewScrollTarget(
  previousTarget: PreviewTarget,
  nextTarget: PreviewTarget,
): void {
  const previousKey = previewTargetKey(previousTarget);
  const nextKey = previewTargetKey(nextTarget);
  if (previousKey === nextKey) return;

  for (const [key, previous] of [...registrationByTarget]) {
    if (previous.targetKey !== previousKey) continue;
    registrationByTarget.delete(key);
    const nextRegistrationKey = JSON.stringify([previous.scope, nextKey]);
    if (registrationByTarget.has(nextRegistrationKey)) {
      removeReference(previous.viewKey);
      continue;
    }
    registrationByTarget.set(nextRegistrationKey, {
      ...previous,
      canvasId: nextTarget.canvasId,
      targetKey: nextKey,
    });
  }
}

export function forgetPreviewScrollCanvas(canvasId: string): void {
  if (!canvasId) return;
  const removedViewKeys = new Set<string>();
  for (const [key, registration] of registrationByTarget) {
    if (registration.canvasId !== canvasId) continue;
    registrationByTarget.delete(key);
    removedViewKeys.add(registration.viewKey);
    removeReference(registration.viewKey);
  }

  const fileTargetPrefix = `${JSON.stringify(['file', canvasId]).slice(0, -1)},`;
  const viewKeyPrefixes = [
    `chat:${canvasId}:`,
    `node:${canvasId}:`,
    fileTargetPrefix,
  ];
  for (const viewKey of scrollPositionByViewKey.keys()) {
    if (viewKeyPrefixes.some((prefix) => viewKey.startsWith(prefix))) {
      removedViewKeys.add(viewKey);
    }
  }
  for (const viewKey of removedViewKeys) {
    if (!referenceCountByViewKey.has(viewKey))
      scrollPositionByViewKey.delete(viewKey);
  }
}

export const rememberMessageListScrollPosition = rememberPreviewScrollPosition;
export const restoreMessageListScrollPosition = restorePreviewScrollPosition;
export const registerMessageListScrollTarget = registerPreviewScrollTarget;
export const reconcileMessageListScrollTargets = reconcilePreviewScrollTargets;
export const forgetMessageListScrollPosition = forgetPreviewScrollPosition;
export const forgetMessageListScrollTarget = forgetPreviewScrollTarget;
export const replaceMessageListScrollTarget = replacePreviewScrollTarget;
export const forgetMessageListScrollCanvas = forgetPreviewScrollCanvas;
