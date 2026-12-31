// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import deepEqual from 'fast-deep-equal';
import { ArrowDown, ArrowUp } from 'lucide-react';
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import { Virtuoso } from 'react-virtuoso';

import { Button } from '@/components/Common/Button';
import { Loading } from '@/components/Common/Loading';
import { ThinkingIndicator } from '@/components/Common/ThinkingIndicator';
import { ToastCard } from '@/components/Common/Toast';
import { hashSearchSource } from '@/hooks/useSearchSource';
import { responseState, failedMessageActions } from '@/store/chatDelivery';
import {
  historyMessageIds,
  supersededFailedStarts,
} from '@/store/chatHistoryCache';
import {
  captureMessageListScrollAnchor,
  messageAnchorDelta,
  readChatViewport,
  readMessageListScrollBookmark,
  rememberMessageListScrollAnchor,
  rememberChatViewport,
} from '@/store/previewWorkspace/scrollMemory';

import { AIMessage } from './AIMessage';
import { isMessageListNearBottom } from './messageListScroll';
import { ReadingNavigation } from './ReadingNavigation';
import { StatusMessage } from './StatusMessage';
import { UserMessage } from './UserMessage';

import '@/components/Common/scrollbar.css';

import type { MessageListPreferredPosition } from './messageListScroll';
import type { ChatHistoryPage } from '@/store/chatHistoryCache';
import type { ChatMessage } from '@/store/chatTypes';
import type { CanvasSearchSource } from '@huabu/shared';
import type {
  ListProps,
  ListRange,
  ScrollSeekPlaceholderProps,
  VirtuosoHandle,
} from 'react-virtuoso';

interface MessageListProps {
  readingLab?: boolean;
  onLatestVisibleChange?: (visible: boolean) => void;
  messages: ChatMessage[];
  activationId?: number;
  threadId?: string;
  isLoading: boolean;
  /**
   * A Stop was sent and is not confirmed yet. Display only: the run reads as
   * stopped (no streaming indicator) while the loading logic is unchanged.
   */
  stopping?: boolean;
  isHistoryLoading?: boolean;
  isHistoryReady?: boolean;
  steerRequestId?: string;
  hideAIActions?: boolean;
  /** Resend the user message the failed row belongs to. */
  onRetry?: (message: Extract<ChatMessage, { role: 'user' }>) => void;
  onRemoveFailed?: (canvasId: string, id: string) => void;
  hasOlderHistory?: boolean;
  isLoadingOlderHistory?: boolean;
  olderHistoryError?: string;
  onLoadOlderHistory?: () => void;
  historyPages?: ChatHistoryPage[];
  onLoadHistoryPage?: (page: ChatHistoryPage) => void;
  onVisibleMessagesChange?: (ids: string[]) => void;
  historyPageError?: string;
  /** Retries whichever history read failure the alert is showing. */
  onRetryHistory?: () => void;
  viewKey?: string;
  isActive?: boolean;
  openPosition?: MessageListPreferredPosition;
  /**
   * A turn to open on instead of `openPosition`, by its history id: the
   * list goes to the turn's first user message and briefly tints its bubble.
   * A turn older than what is loaded is read first; one that cannot be
   * found leaves the list at `openPosition`.
   */
  openTurn?: string;
  openPositionRequestNonce?: number;
  onOpenPositionHandled?: (nonce: number) => void;
}

const EMPTY_PAGES: ChatHistoryPage[] = [];
/** How long the turn a conversation was opened on stays marked. */
const TURN_MARK_MS = 2400;
const WAITING_FOR_AI_DELAY_MS = 300;

/**
 * The id of the first message that is not in the history yet: the opening
 * of a turn still running on the device that started it.
 */
function firstUnsettled(messages: readonly ChatMessage[]): string | undefined {
  let start: string | undefined;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (!message || message.historyTurnId) break;
    // A send that never reached the server started no turn.
    if (message.role === 'user' && message.delivery === 'undelivered') continue;
    start = message.id;
  }
  return start;
}

/** Stable local user IDs need not carry the history turn's prefix. */
function firstOfTurn(
  ids: readonly string[],
  byId: ReadonlyMap<string, ChatMessage>,
  pages: readonly ChatHistoryPage[],
  turn: string,
): string | undefined {
  const evictedUsers = new Map<string, string>();
  for (const page of pages) {
    if (page.loaded) continue;
    for (const [, id, turnId] of page.requestIds ?? [])
      if (turnId) evictedUsers.set(id, turnId);
  }
  let fallback: string | undefined;
  for (const id of ids) {
    const message = byId.get(id);
    const turnId = message?.historyTurnId ?? evictedUsers.get(id);
    if (turnId !== undefined ? turnId !== turn : !id.startsWith(`${turn}:`))
      continue;
    if (!message || message.role === 'user') return id;
    fallback ??= id;
  }
  return fallback;
}
const FIRST_INDEX = 1_000_000;
const CONTENT_INSET =
  'pl-3 pr-[max(0px,calc(0.75rem-var(--chat-scrollbar-width,0px)))]';

function WaitingForAIStatus({ since }: { since: number }) {
  const { t } = useTranslation();
  const deadline = since + WAITING_FOR_AI_DELAY_MS;
  const [visible, setVisible] = useState(() => Date.now() >= deadline);
  useEffect(() => {
    if (visible) return;
    const timer = setTimeout(() => setVisible(true), deadline - Date.now());
    return () => clearTimeout(timer);
  }, [deadline, visible]);
  return visible ? (
    <span className="text-fg-muted inline-block text-sm" role="status">
      {t('chat.waitingForAI')}
    </span>
  ) : null;
}

function StaticPlaceholder() {
  return (
    <Loading
      variant="skeleton"
      layout="bare"
      className="w-full [&_.skeleton-line]:animate-none!"
    />
  );
}

function ScrollPlaceholder({
  height,
  index,
  context,
}: ScrollSeekPlaceholderProps & {
  context?: { ids: string[]; first: number };
}) {
  return (
    <div
      data-chat-seek-placeholder
      data-chat-message-id={context?.ids[index - context.first]}
      data-chat-row-loading
      className={`flex items-center overflow-hidden ${CONTENT_INSET}`}
      style={{ height }}
      aria-hidden="true"
    >
      <StaticPlaceholder />
    </div>
  );
}

function PositionedRows({
  context,
  ...props
}: ListProps & { context: { placeRows: (margin: number) => void } }) {
  // Virtuoso commits its own range and padding after the parent layout effect.
  // Position those rows before paint rather than waiting for ResizeObserver.
  useLayoutEffect(() =>
    context.placeRows(
      typeof props.style?.marginTop === 'number' ? props.style.marginTop : 0,
    ),
  );
  return <div {...props} />;
}

const VIRTUAL_COMPONENTS = {
  List: PositionedRows,
  ScrollSeekPlaceholder: ScrollPlaceholder,
};

export const MessageList = memo(function MessageList(props: MessageListProps) {
  // A different thread must never inherit another thread's virtual measurements.
  return (
    <VirtualMessageList key={props.viewKey ?? props.threadId} {...props} />
  );
});

function VirtualMessageList({
  readingLab = false,
  onLatestVisibleChange,
  messages,
  activationId,
  threadId,
  isLoading,
  stopping = false,
  isHistoryLoading,
  isHistoryReady = true,
  steerRequestId,
  hideAIActions,
  onRetry,
  onRemoveFailed,
  hasOlderHistory,
  isLoadingOlderHistory,
  olderHistoryError,
  onLoadOlderHistory,
  historyPages = EMPTY_PAGES,
  onLoadHistoryPage,
  onVisibleMessagesChange,
  historyPageError,
  onRetryHistory,
  viewKey,
  isActive = true,
  openPosition = 'bottom',
  openTurn,
  openPositionRequestNonce,
  onOpenPositionHandled,
}: MessageListProps) {
  const { t } = useTranslation();
  const list = useRef<VirtuosoHandle>(null);
  const responseRow = useRef<HTMLDivElement>(null);
  const [scroller, setScroller] = useState<HTMLElement | null>(null);
  // Activity detaches refs while hidden, but the scroll parent is still the
  // same node. Clearing it would unmount Virtuoso and lose measured rows.
  const attachScroller = useCallback((node: HTMLDivElement | null) => {
    if (node) setScroller(node);
  }, []);
  const [listHeight, setListHeight] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);
  const [layoutVersion, setLayoutVersion] = useState(0);
  const fillingLatest = useRef(false);
  const byId = useMemo(
    () => new Map(messages.map((message) => [message.id, message])),
    [messages],
  );
  const superseded = useMemo(
    () => supersededFailedStarts(messages),
    [messages],
  );
  const currentMessages = useRef(byId);
  currentMessages.current = byId;
  const [indexState, setIndexState] = useState(() => ({
    ids: historyMessageIds(historyPages, messages),
    pages: historyPages,
    loadedIds: messages.map((message) => message.id),
    first: FIRST_INDEX,
  }));
  let { ids, first } = indexState;
  if (
    indexState.pages !== historyPages ||
    indexState.loadedIds.length !== messages.length ||
    messages.some(
      (message, index) => message.id !== indexState.loadedIds[index],
    )
  ) {
    ids = historyMessageIds(historyPages, messages);
    const previousFirst = indexState.ids[0];
    const prepended = previousFirst ? ids.indexOf(previousFirst) : -1;
    const removed = ids[0] ? indexState.ids.indexOf(ids[0]) : -1;
    // Virtuoso defers prepends to compensate the current scroll position.
    // A refreshed window that grows at both ends is not a history prepend:
    // deferring it would briefly publish the old range without the new tail.
    if (prepended <= 0 || ids.at(-1) === indexState.ids.at(-1))
      first += prepended >= 0 ? -prepended : Math.max(0, removed);
    setIndexState({
      ids,
      first,
      pages: historyPages,
      loadedIds: messages.map((message) => message.id),
    });
  }
  const [away, setAway] = useState(false);
  const [readingRow, setReadingRow] = useState<{
    id: string;
    clipped: boolean;
  }>();
  const previousQuestion = useMemo(() => {
    if (!readingRow) return;
    const top = ids.indexOf(readingRow.id);
    for (let i = readingRow.clipped ? top : top - 1; i >= 0; i--) {
      const id = ids[i];
      if (!id) break;
      const message = byId.get(id);
      if (!message) break;
      if (message.role === 'user' && !superseded.has(id)) return id;
    }
  }, [readingRow, ids, byId, superseded]);
  const updateAway = useCallback(() => {
    if (!scroller) return;
    const gap =
      scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    setAway((wasAway) => gap > (wasAway ? 50 : 160));
  }, [scroller]);
  const [hasNew, setHasNew] = useState(false);
  const [range, setRange] = useState<ListRange>();
  /** A turn the opening asked for that is not loaded yet. */
  const [soughtTurn, setSoughtTurn] = useState<string>();
  /** The first message of the turn the list opened on, while it is marked. */
  const [markedMessage, setMarkedMessage] = useState<string>();
  const [search, setSearch] = useState<{
    source?: CanvasSearchSource;
    target?: string;
  }>();
  const [localFind, setLocalFind] = useState(false);
  const materializeSearch =
    localFind || (search !== undefined && !search.source);
  const scanned = useRef(new Set<string>());
  const heights = useRef(new Map<string, number>());
  const viewportSize = useRef<string | undefined>(undefined);
  const anchor = useRef(readMessageListScrollBookmark(viewKey));
  const capturedTop = useRef<number | undefined>(undefined);
  const measuredFirst = useRef(first);
  const prependEstimate = useRef(0);
  const [returnTo, setReturnTo] = useState<typeof anchor.current>();
  const [questions, setQuestions] = useState(() => new Map<string, string>());
  const ready = useRef(false);
  const positioning = useRef(false);
  const active = useRef(isActive);
  active.current = isActive;
  const pendingFrame = useRef(0);
  const settleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const bottomRequest = useRef(false);
  const following = useRef(false);
  const followingSteer = useRef<string | undefined>(undefined);
  const atBottom = useRef(true);
  const latestUser = messages.findLast((message) => message.role === 'user');
  const previousUser = useRef(latestUser);
  const historyWasReady = useRef(isHistoryReady && !isHistoryLoading);
  const placementRequest = useRef(false);
  const targetIndex = useRef(0);
  const allowHistoryLoad = useRef(false);
  const seeking = useRef(false);
  const lastScrollTop = useRef(0);
  const scrollbarDragging = useRef(false);
  const anchorCorrectionUntil = useRef(0);
  const [isSeeking, setIsSeeking] = useState(false);
  const [seekLoading, setSeekLoading] = useState(false);
  const [visibleMissing, setVisibleMissing] = useState(false);
  const touchY = useRef<number | undefined>(undefined);
  const positionDeadline = useRef(0);
  const handledRequest = useRef<number | undefined>(undefined);
  const previousTail = useRef(messages.at(-1));
  const reportLatestVisible = useCallback(() => {
    const tailId = ids.at(-1);
    const tailRendered =
      !tailId ||
      Array.from(
        scroller?.querySelectorAll<HTMLElement>('[data-chat-message-id]') ?? [],
      ).some(
        (row) =>
          row.dataset.chatMessageId === tailId &&
          !row.hasAttribute('data-chat-row-loading'),
      );
    onLatestVisibleChange?.(
      !!scroller &&
        scroller.clientHeight > 0 &&
        isActive &&
        isHistoryReady &&
        !isHistoryLoading &&
        (ready.current || !ids.length) &&
        !positioning.current &&
        !seeking.current &&
        tailRendered &&
        isMessageListNearBottom(scroller),
    );
  }, [
    scroller,
    ids,
    isActive,
    isHistoryReady,
    isHistoryLoading,
    onLatestVisibleChange,
  ]);
  useEffect(() => {
    reportLatestVisible();
    return () => onLatestVisibleChange?.(false);
  }, [reportLatestVisible, messages, isSeeking, onLatestVisibleChange]);
  const updateReadingRow = useCallback(
    (next: NonNullable<typeof anchor.current>) => {
      const id = next.messageId;
      const clipped = next.offsetTop < -1;
      setReadingRow((row) =>
        row?.id === id && row.clipped === clipped ? row : { id, clipped },
      );
    },
    [],
  );
  const updateReadingAnchor = useCallback(
    (next: NonNullable<typeof anchor.current>) => {
      anchor.current = next;
      updateReadingRow(next);
    },
    [updateReadingRow],
  );

  const saveAnchor = useCallback(() => {
    if (
      !scroller ||
      (readingLab && first < measuredFirst.current) ||
      !ready.current ||
      !active.current ||
      positioning.current ||
      !scroller.clientHeight
    )
      return;
    const next = captureMessageListScrollAnchor(
      scroller,
      readingLab ? 'line' : 'block',
    );
    if (!next) return;
    capturedTop.current = scroller.scrollTop;
    updateReadingAnchor(next);
    rememberMessageListScrollAnchor(scroller, viewKey, next);
    rememberChatViewport(viewKey, {
      scrollTop: scroller.scrollTop,
      atBottom: isMessageListNearBottom(scroller),
    });
  }, [scroller, viewKey, updateReadingAnchor, readingLab, first]);

  useLayoutEffect(() => {
    if (
      !readingLab ||
      !isActive ||
      !isHistoryReady ||
      isHistoryLoading ||
      seekLoading ||
      isSeeking ||
      visibleMissing
    )
      return;
    // A seek may have captured placeholders before the real rows were mounted.
    if (
      scroller &&
      !anchor.current?.source?.line &&
      !anchor.current?.source?.prose &&
      captureMessageListScrollAnchor(scroller, 'line')?.source
    )
      saveAnchor();
  }, [
    readingLab,
    isActive,
    isHistoryReady,
    isHistoryLoading,
    seekLoading,
    isSeeking,
    visibleMissing,
    saveAnchor,
    scroller,
  ]);

  useEffect(() => {
    if (
      !readingLab ||
      !isActive ||
      !scroller ||
      isHistoryLoading ||
      !isHistoryReady ||
      seekLoading ||
      visibleMissing
    )
      return;
    const bounds = scroller.getBoundingClientRect();
    const seen = new Set<string>();
    for (const row of scroller.querySelectorAll<HTMLElement>(
      '[data-chat-message-id]',
    )) {
      const rect = row.getBoundingClientRect();
      if (
        rect.bottom > bounds.top &&
        rect.top < bounds.bottom &&
        row.dataset.chatMessageId
      )
        seen.add(row.dataset.chatMessageId);
    }
    const turns = new Set(
      [...seen].map((id) => byId.get(id)?.historyTurnId).filter(Boolean),
    );
    setQuestions((previous) => {
      const next = new Map<string, string>();
      for (const id of ids) {
        if (superseded.has(id)) continue;
        const message = byId.get(id);
        if (
          message?.role === 'user' &&
          (previous.has(id) ||
            seen.has(id) ||
            (message.historyTurnId && turns.has(message.historyTurnId)))
        )
          next.set(id, message.content.trim().slice(0, 80));
        else if (!message && previous.has(id))
          next.set(id, previous.get(id) ?? '');
      }
      if (
        next.size === previous.size &&
        [...next].every(([id, text]) => previous.get(id) === text)
      )
        return previous;
      return next;
    });
  }, [
    readingLab,
    isActive,
    scroller,
    isHistoryLoading,
    isHistoryReady,
    seekLoading,
    visibleMissing,
    ids,
    byId,
    readingRow,
    range,
    superseded,
  ]);

  useLayoutEffect(() => {
    if (!anchor.current || ids.includes(anchor.current.messageId)) return;
    // Completion can replace live IDs without emitting a scroll event.
    const reconciled = readMessageListScrollBookmark(viewKey);
    if (reconciled && ids.includes(reconciled.messageId)) {
      updateReadingAnchor(reconciled);
      return;
    }
    if (
      !scroller ||
      !isActive ||
      !ready.current ||
      positioning.current ||
      !ids.length
    )
      return;
    // Edited responses can have no alias. Virtuoso and the rich-text
    // renderer can mount the replacement in separate commits.
    const obsolete = anchor.current;
    const captureReplacement = () => {
      if (anchor.current !== obsolete) return true;
      const next = captureMessageListScrollAnchor(scroller);
      if (!next || !ids.includes(next.messageId)) return false;
      updateReadingAnchor(next);
      rememberMessageListScrollAnchor(scroller, viewKey, next);
      return true;
    };
    if (captureReplacement()) return;
    const observer = new MutationObserver(() => {
      if (captureReplacement()) observer.disconnect();
    });
    observer.observe(scroller, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [ids, viewKey, updateReadingAnchor, scroller, isActive]);

  const correctAnchor = useCallback(
    (keepBottom = false, passive = false, prepend?: number) => {
      if (
        !scroller ||
        !active.current ||
        !scroller.clientHeight ||
        seeking.current ||
        scrollbarDragging.current
      )
        return;
      if (keepBottom || bottomRequest.current || following.current) {
        anchorCorrectionUntil.current = performance.now() + 200;
        scroller.scrollTop = scroller.scrollHeight;
        atBottom.current = true;
        return;
      }
      if (!anchor.current) return;
      const saved = anchor.current;
      const row = Array.from(
        scroller.querySelectorAll<HTMLElement>('[data-chat-message-id]'),
      ).find((element) => element.dataset.chatMessageId === saved.messageId);
      if (row) {
        if (
          placementRequest.current &&
          !currentMessages.current.has(saved.messageId)
        )
          return;
        let delta = messageAnchorDelta(
          row,
          scroller.getBoundingClientRect().top,
          saved,
          placementRequest.current,
        );
        if (prepend !== undefined && capturedTop.current !== undefined) {
          // The temporary list margin becomes a scrollBy. Everything else
          // since capture belongs to the reader, including a reversed drag.
          delta += scroller.scrollTop - capturedTop.current - prepend;
        } else if (readingLab && passive && capturedTop.current !== undefined) {
          // Preserve movement not yet reported by the scroll event. Only
          // subtract the part that actually explains the measured error.
          const pending = scroller.scrollTop - capturedTop.current;
          if (pending * delta < 0)
            delta +=
              Math.sign(pending) * Math.min(Math.abs(pending), Math.abs(delta));
        }
        if (Math.abs(delta) > 0.5) {
          anchorCorrectionUntil.current = performance.now() + 200;
          scroller.scrollTop += delta;
        }
      } else if (placementRequest.current) {
        list.current?.scrollToIndex({
          index: targetIndex.current,
          align: 'start',
        });
      }
    },
    [scroller, readingLab],
  );

  useLayoutEffect(() => {
    if (
      !readingLab ||
      !scroller ||
      !isActive ||
      !isHistoryReady ||
      isHistoryLoading
    )
      return;
    // Milkdown can mount the paragraphs after the list has measured its rows.
    const correctReadingPoint = () => {
      if (
        first < measuredFirst.current ||
        !ready.current ||
        positioning.current ||
        following.current ||
        seeking.current ||
        scrollbarDragging.current
      )
        return;
      correctAnchor(false, true);
      saveAnchor();
    };
    const paragraphs = new ResizeObserver(() => {
      if (anchor.current?.source?.prose) correctReadingPoint();
    });
    const observeProse = () => {
      paragraphs.disconnect();
      for (const p of scroller.querySelectorAll('[data-cv-block] p'))
        paragraphs.observe(p, { box: 'border-box' });
    };
    observeProse();
    // Equal and opposite changes within a fence don't resize its row.
    const observer = new MutationObserver((records) => {
      if (
        records.some(
          (record) =>
            record.type === 'childList' &&
            [...record.addedNodes, ...record.removedNodes].some(
              (node) =>
                node instanceof Element &&
                (node.matches('p') || node.querySelector('p')),
            ),
        )
      )
        observeProse();
      if (
        anchor.current?.source?.line &&
        records.some(
          (record) =>
            record.target instanceof Element &&
            record.target.closest('pre code'),
        )
      )
        correctReadingPoint();
    });
    observer.observe(scroller, {
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'style'],
      childList: true,
    });
    return () => {
      observer.disconnect();
      paragraphs.disconnect();
    };
  }, [
    readingLab,
    first,
    scroller,
    isActive,
    isHistoryReady,
    isHistoryLoading,
    saveAnchor,
    correctAnchor,
  ]);

  const rowContext = useMemo(
    () => ({
      ids,
      first,
      placeRows: (margin: number) => {
        if (readingLab && first < measuredFirst.current && margin > 0)
          prependEstimate.current = margin;
        if (placementRequest.current) correctAnchor();
      },
    }),
    [ids, first, correctAnchor, readingLab],
  );

  const settlePosition = useCallback(() => {
    cancelAnimationFrame(pendingFrame.current);
    clearTimeout(settleTimer.current);
    pendingFrame.current = requestAnimationFrame(() => {
      correctAnchor();
      const finish = () => {
        correctAnchor();
        if (
          placementRequest.current &&
          anchor.current &&
          !currentMessages.current.has(anchor.current.messageId)
        )
          return;
        bottomRequest.current = false;
        placementRequest.current = false;
        positioning.current = false;
        ready.current = true;
        if (scroller) {
          atBottom.current = isMessageListNearBottom(scroller);
          if (atBottom.current) setHasNew(false);
        }
        saveAnchor();
        reportLatestVisible();
        setLayoutVersion((version) => version + 1);
      };
      if (placementRequest.current) {
        // Let the requested tail finish its initial Markdown measurement, not
        // subsequent streaming. User input cancels this bounded placement.
        settleTimer.current = setTimeout(
          finish,
          Math.max(
            0,
            Math.min(100, positionDeadline.current - performance.now()),
          ),
        );
      } else {
        pendingFrame.current = requestAnimationFrame(finish);
      }
    });
  }, [correctAnchor, saveAnchor, scroller, reportLatestVisible]);

  const takeControl = useCallback(() => {
    // A turn still being read back for is no longer wanted once the reader
    // has the view: it would take it back when its page arrived.
    setSoughtTurn(undefined);
    fillingLatest.current = false;
    following.current = false;
    followingSteer.current = undefined;
    lastScrollTop.current = scroller?.scrollTop ?? 0;
    anchorCorrectionUntil.current = 0;
    allowHistoryLoad.current = true;
    bottomRequest.current = false;
    placementRequest.current = false;
    positioning.current = false;
    cancelAnimationFrame(pendingFrame.current);
    clearTimeout(settleTimer.current);
    ready.current = true;
    saveAnchor();
  }, [saveAnchor, scroller]);

  useEffect(() => {
    const release = () => {
      if (!scrollbarDragging.current) return;
      scrollbarDragging.current = false;
      saveAnchor();
      setLayoutVersion((version) => version + 1);
    };
    window.addEventListener('pointerup', release);
    window.addEventListener('pointercancel', release);
    window.addEventListener('blur', release);
    return () => {
      scrollbarDragging.current = false;
      window.removeEventListener('pointerup', release);
      window.removeEventListener('pointercancel', release);
      window.removeEventListener('blur', release);
    };
  }, [saveAnchor]);

  const scrollSeekConfiguration = useMemo(
    () => ({
      enter: (velocity: number) => {
        if (
          !seekLoading ||
          !allowHistoryLoad.current ||
          placementRequest.current ||
          positioning.current ||
          performance.now() < anchorCorrectionUntil.current ||
          Math.abs(velocity) < 800
        )
          return false;
        takeControl();
        seeking.current = true;
        setIsSeeking(true);
        return true;
      },
      exit: (velocity: number) => {
        if (Math.abs(velocity) > 80) return false;
        saveAnchor();
        seeking.current = false;
        setIsSeeking(false);
        return true;
      },
    }),
    [saveAnchor, seekLoading, takeControl],
  );

  const jump = useCallback(
    (id?: string, bookmark?: typeof anchor.current) => {
      const index = id ? ids.indexOf(id) : ids.length - 1;
      if (index < 0) return;
      if (id) following.current = false;
      positioning.current = true;
      placementRequest.current = true;
      allowHistoryLoad.current = !!id;
      targetIndex.current = index;
      bottomRequest.current = !id;
      positionDeadline.current = performance.now() + 500;
      // A second navigation click can arrive before the target settles.
      if (id) updateReadingAnchor(bookmark ?? { messageId: id, offsetTop: 0 });
      else anchor.current = undefined;
      // A retained row is already positioned by correctAnchor. A second
      // index-based jump would race the measured offset as editors remount.
      if (!bookmark)
        list.current?.scrollToIndex({
          index,
          align: id ? 'start' : 'end',
          offset: 0,
          behavior: 'auto',
        });
      if (!id) setHasNew(false);
      if (!id || bookmark) correctAnchor();
      settlePosition();
    },
    [ids, correctAnchor, settlePosition, updateReadingAnchor],
  );

  useLayoutEffect(
    () => () => {
      followingSteer.current = undefined;
    },
    [activationId, isActive],
  );

  useLayoutEffect(() => {
    const newUser =
      latestUser?.id !== previousUser.current?.id ||
      (latestUser &&
        !latestUser.historyTurnId &&
        latestUser.requestId !== previousUser.current?.requestId);
    previousUser.current = latestUser;
    const wasReady = historyWasReady.current;
    historyWasReady.current = isHistoryReady && !isHistoryLoading;
    if (!isActive || search || localFind) {
      followingSteer.current = undefined;
      return;
    }
    // Hydration releases the live scroll anchor. Only the same Steer may
    // resume following, and takeControl cancels that intent during the gap.
    if (steerRequestId && following.current)
      followingSteer.current = steerRequestId;
    if (!historyWasReady.current) return;
    const resumedSteer =
      followingSteer.current &&
      latestUser &&
      latestUser.historyTurnId &&
      latestUser.requestId === followingSteer.current;
    if (resumedSteer || !steerRequestId) followingSteer.current = undefined;
    if (!wasReady && !resumedSteer) return;
    if (
      resumedSteer ||
      (newUser &&
        latestUser &&
        (!latestUser.historyTurnId || latestUser.historyTurnActive) &&
        atBottom.current)
    )
      following.current = true;
    if (following.current) jump();
  }, [
    messages,
    latestUser,
    steerRequestId,
    isActive,
    isHistoryReady,
    isHistoryLoading,
    search,
    localFind,
    jump,
  ]);

  const hasMessages = ids.length > 0;
  useLayoutEffect(() => {
    if (!fillingLatest.current || isLoadingOlderHistory) return;
    fillingLatest.current = false;
    if (isActive && !olderHistoryError && !allowHistoryLoad.current) jump();
  }, [isLoadingOlderHistory, isActive, olderHistoryError, jump]);

  // Use the last visible scroll/placement snapshot. During Activity cleanup
  // the next tab can already share the layout and shrink this viewport.
  useLayoutEffect(() => {
    if (
      !scroller ||
      !isActive ||
      isHistoryLoading ||
      !isHistoryReady ||
      !ids.length
    )
      return;
    const explicit =
      openPositionRequestNonce !== undefined &&
      handledRequest.current !== openPositionRequestNonce;
    let saved = anchor.current;
    if (saved && !ids.includes(saved.messageId)) {
      const reconciled = readMessageListScrollBookmark(viewKey);
      if (reconciled && ids.includes(reconciled.messageId)) {
        updateReadingAnchor(reconciled);
        saved = reconciled;
      }
    }
    if (explicit) {
      handledRequest.current = openPositionRequestNonce;
      const turnStart = openTurn
        ? firstOfTurn(ids, byId, historyPages, openTurn)
        : undefined;
      // A turn still running on the device that started it is not in the
      // history yet, so its messages do not carry its id. Only when no
      // older history is left unread is a turn that is not among the loaded
      // ones known to be that one; until then it is looked for like any
      // other, and the list waits at the end, where a running turn is.
      const liveStart =
        openTurn && !turnStart && !hasOlderHistory
          ? firstUnsettled(messages)
          : undefined;
      // Whatever an earlier request was still reading back for, this one
      // replaces it.
      setSoughtTurn(undefined);
      if (turnStart ?? liveStart) {
        jump(turnStart ?? liveStart);
        setMarkedMessage(turnStart ?? liveStart);
      } else {
        jump(
          openPosition === 'last-user'
            ? [...messages].reverse().find((m) => m.role === 'user')?.id
            : undefined,
        );
        // Older than what is loaded: read back until the turn shows.
        if (openTurn && hasOlderHistory) setSoughtTurn(openTurn);
      }
      onOpenPositionHandled?.(openPositionRequestNonce);
    } else if (!ready.current && !following.current) {
      if (
        saved &&
        !readChatViewport(viewKey)?.atBottom &&
        ids.includes(saved.messageId)
      ) {
        jump(saved.messageId, saved);
      } else jump();
    }
    return () => {
      following.current = false;
      if (anchor.current) onVisibleMessagesChange?.([anchor.current.messageId]);
      seeking.current = false;
      setIsSeeking(false);
      setSeekLoading(false);
      ready.current = false;
    };
    // Data growth is not an activation and must never issue another jump.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    scroller,
    isActive,
    activationId,
    isHistoryLoading,
    isHistoryReady,
    hasMessages,
    openPositionRequestNonce,
    materializeSearch,
  ]);

  useEffect(
    () => () => {
      cancelAnimationFrame(pendingFrame.current);
      clearTimeout(settleTimer.current);
    },
    [],
  );

  const updateVisibleLoading = useCallback(() => {
    if (!scroller || !active.current) return;
    const top = scroller.getBoundingClientRect().top + scroller.clientTop;
    const bottom = top + scroller.clientHeight;
    setVisibleMissing(
      [
        ...scroller.querySelectorAll<HTMLElement>('[data-chat-message-id]'),
      ].some((row) => {
        if (currentMessages.current.has(row.dataset.chatMessageId ?? ''))
          return false;
        const bounds = row.getBoundingClientRect();
        return bounds.bottom > top && bounds.top < bottom;
      }),
    );
  }, [scroller]);

  useLayoutEffect(() => {
    if (
      !readingLab ||
      first >= measuredFirst.current ||
      !scroller ||
      !isActive ||
      !ready.current ||
      positioning.current ||
      seeking.current ||
      scrollbarDragging.current ||
      !ids[0]
    ) {
      measuredFirst.current = first;
      prependEstimate.current = 0;
      return;
    }
    // Don't replace the bookmark with Virtuoso's estimated prepend position.
    // Measure only after the new head has mounted, before the next scroll event.
    const head = ids[0];
    const size = new ResizeObserver(() => {
      clearTimeout(timeout);
      size.disconnect();
      measuredFirst.current = first;
      if (
        !positioning.current &&
        !seeking.current &&
        !scrollbarDragging.current &&
        !following.current
      )
        correctAnchor(false, true, prependEstimate.current || undefined);
      prependEstimate.current = 0;
      saveAnchor();
    });
    const observer = new MutationObserver(measure);
    function measure() {
      const row = scroller?.querySelector('[data-chat-message-id]');
      if (!row || row.getAttribute('data-chat-message-id') !== head) return;
      observer.disconnect();
      size.observe(row);
    }
    observer.observe(scroller, { childList: true, subtree: true });
    measure();
    const cancel = () => {
      measuredFirst.current = first;
      prependEstimate.current = 0;
      observer.disconnect();
      size.disconnect();
      saveAnchor();
    };
    const timeout = setTimeout(cancel, 250);
    return () => {
      clearTimeout(timeout);
      observer.disconnect();
      size.disconnect();
    };
  }, [readingLab, first, scroller, isActive, ids, correctAnchor, saveAnchor]);

  useLayoutEffect(() => {
    if (!scroller || !isActive) return;
    const updateScrollbarWidth = () =>
      scroller.style.setProperty(
        '--chat-scrollbar-width',
        `${scroller.offsetWidth - scroller.clientWidth}px`,
      );
    updateScrollbarWidth();
    updateVisibleLoading();
    const observer = new ResizeObserver((entries) => {
      updateVisibleLoading();
      let changed = false;
      let keepBottom = false;
      entries.forEach(({ target }) => {
        if (!(target instanceof HTMLElement)) return;
        const id = target.dataset.chatMessageId;
        if (
          id &&
          byId.has(id) &&
          !target.hasAttribute('data-chat-row-loading')
        ) {
          const height = target.getBoundingClientRect().height;
          const previous = heights.current.get(id);
          if (previous !== undefined && Math.abs(previous - height) > 0.5)
            changed = true;
          if (height > 0) heights.current.set(id, height);
        } else if (target === scroller) {
          updateScrollbarWidth();
          setViewportHeight(scroller.clientHeight);
          const size = `${scroller.clientWidth}:${scroller.clientHeight}`;
          if (
            viewportSize.current !== undefined &&
            viewportSize.current !== size
          ) {
            changed = true;
            keepBottom = atBottom.current;
          }
          viewportSize.current = size;
        }
      });
      updateAway();
      reportLatestVisible();
      if (placementRequest.current || following.current) {
        if (placementRequest.current) correctAnchor();
        settlePosition();
        return;
      }
      if (
        seeking.current ||
        scrollbarDragging.current ||
        !changed ||
        (readingLab && first < measuredFirst.current) ||
        !ready.current ||
        positioning.current
      )
        return;
      // Passive reflow must not reserve the next two frames: a wheel input
      // can move the reader before a deferred correction runs.
      correctAnchor(keepBottom, true);
      atBottom.current = isMessageListNearBottom(scroller);
      saveAnchor();
    });
    const rows = scroller.querySelectorAll<HTMLElement>(
      '[data-chat-message-id]',
    );
    rows.forEach((row) => {
      const id = row.dataset.chatMessageId;
      if (
        id &&
        byId.has(id) &&
        !row.hasAttribute('data-chat-row-loading') &&
        !heights.current.has(id)
      )
        heights.current.set(id, row.getBoundingClientRect().height);
      observer.observe(row);
    });
    if (responseRow.current) observer.observe(responseRow.current);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [
    scroller,
    ids,
    range,
    first,
    readingLab,
    stopping,
    isLoading,
    isActive,
    correctAnchor,
    saveAnchor,
    settlePosition,
    byId,
    updateVisibleLoading,
    updateAway,
    reportLatestVisible,
  ]);

  useEffect(() => {
    if (!isHistoryReady) return;
    const tail = messages.at(-1);
    const previous = previousTail.current;
    // A history refresh reconstructs even unchanged persisted messages.
    if (
      tail &&
      previous &&
      tail !== previous &&
      (!tail.historyTurnId ||
        tail.id !== previous.id ||
        !deepEqual(tail, previous))
    )
      setHasNew(true);
    previousTail.current = tail;
  }, [messages, isHistoryReady]);

  const visibleIds = useMemo(() => {
    if (!range) return [];
    return ids.slice(
      Math.max(0, range.startIndex - first),
      range.endIndex - first + 1,
    );
  }, [range, ids, first]);
  useEffect(() => {
    if (!seekLoading || !scroller) return;
    if (!isActive) {
      setSeekLoading(false);
      return;
    }
    if (isSeeking) return;
    // Keep rich-text mounting and its initial remeasurement behind one loading surface.
    let deadline: number | undefined;
    let timer: ReturnType<typeof setTimeout>;
    const visibleRows = () => {
      const top = scroller.getBoundingClientRect().top + scroller.clientTop;
      const bottom = top + scroller.clientHeight;
      return [
        ...scroller.querySelectorAll<HTMLElement>('[data-chat-message-id]'),
      ].filter((row) => {
        const bounds = row.getBoundingClientRect();
        return bounds.bottom > top && bounds.top < bottom;
      });
    };
    const settle = () => {
      clearTimeout(timer);
      const rows = visibleRows();
      if (
        !rows.length ||
        rows.some(
          (row) =>
            !byId.has(row.dataset.chatMessageId ?? '') ||
            row.hasAttribute('data-chat-seek-placeholder'),
        )
      ) {
        deadline = undefined;
        return;
      }
      deadline ??= performance.now() + 500;
      timer = setTimeout(
        () => {
          setSeekLoading(false);
        },
        Math.max(0, Math.min(150, deadline - performance.now())),
      );
    };
    const observer = new ResizeObserver((entries) => {
      const visible = new Set<Element>(visibleRows());
      if (
        entries.some(({ target }) => target === scroller || visible.has(target))
      )
        settle();
    });
    scroller
      .querySelectorAll('[data-chat-message-id]')
      .forEach((row) => observer.observe(row));
    observer.observe(scroller);
    scroller.addEventListener('scroll', settle, { passive: true });
    settle();
    return () => {
      clearTimeout(timer);
      observer.disconnect();
      scroller.removeEventListener('scroll', settle);
    };
  }, [seekLoading, scroller, isActive, isSeeking, byId, range]);
  useEffect(() => {
    if (!isActive || !isHistoryReady || isHistoryLoading || isSeeking) return;
    const wanted = new Set([
      ...visibleIds,
      ...(search?.target ? [search.target] : []),
      ...(placementRequest.current && anchor.current
        ? [anchor.current.messageId]
        : []),
    ]);
    historyPages.forEach((page) => {
      if (!page.loaded && page.messageIds.some((id) => wanted.has(id)))
        onLoadHistoryPage?.(page);
    });
    if (visibleIds.length && !search && !localFind)
      onVisibleMessagesChange?.(visibleIds);
  }, [
    visibleIds,
    historyPages,
    isActive,
    isHistoryReady,
    isHistoryLoading,
    onLoadHistoryPage,
    onVisibleMessagesChange,
    search,
    localFind,
    isSeeking,
  ]);

  const loadOlder = useCallback(() => {
    if (
      isActive &&
      ready.current &&
      !positioning.current &&
      !seeking.current &&
      allowHistoryLoad.current &&
      scroller !== null &&
      scroller.scrollTop < 200 &&
      hasOlderHistory &&
      !isLoadingOlderHistory &&
      !olderHistoryError &&
      !search
    ) {
      onLoadOlderHistory?.();
    }
  }, [
    isActive,
    hasOlderHistory,
    isLoadingOlderHistory,
    olderHistoryError,
    onLoadOlderHistory,
    search,
    scroller,
  ]);

  useEffect(() => {
    if (
      !scroller ||
      !isActive ||
      !isHistoryReady ||
      isHistoryLoading ||
      isLoading ||
      !hasOlderHistory ||
      isLoadingOlderHistory ||
      olderHistoryError ||
      historyPageError ||
      search ||
      localFind ||
      isSeeking ||
      viewportHeight <= 0 ||
      (ids.length > 0 && listHeight <= 0)
    )
      return;
    const timer = setTimeout(() => {
      if (
        (ids.length > 0 && !ready.current) ||
        positioning.current ||
        seeking.current ||
        scrollbarDragging.current ||
        scroller.clientHeight <= 0 ||
        scroller.scrollHeight > scroller.clientHeight + 1 ||
        ids.some((id) => !currentMessages.current.has(id))
      )
        return;
      fillingLatest.current = !allowHistoryLoad.current;
      onLoadOlderHistory?.();
    }, 150);
    return () => clearTimeout(timer);
  }, [
    scroller,
    isActive,
    isHistoryReady,
    isHistoryLoading,
    isLoading,
    hasOlderHistory,
    isLoadingOlderHistory,
    olderHistoryError,
    historyPageError,
    search,
    localFind,
    isSeeking,
    viewportHeight,
    listHeight,
    layoutVersion,
    ids,
    historyPages,
    onLoadOlderHistory,
  ]);

  useEffect(() => {
    if (!scroller || !isActive) return;
    const reveal = (event: Event) => {
      event.preventDefault();
      scanned.current.clear();
      setSearch({
        source: (event as CustomEvent<{ source?: CanvasSearchSource }>).detail
          ?.source,
      });
    };
    const finish = () => {
      takeControl();
      setSearch(undefined);
    };
    const openFind = () => {
      setLocalFind(true);
      setSearch({});
    };
    const closeFind = () => {
      takeControl();
      setLocalFind(false);
      setSearch(undefined);
    };
    scroller.addEventListener('chat-reveal-search', reveal);
    scroller.addEventListener('chat-search-finished', finish);
    scroller.addEventListener('chat-find-open', openFind);
    scroller.addEventListener('chat-find-close', closeFind);
    return () => {
      scroller.removeEventListener('chat-reveal-search', reveal);
      scroller.removeEventListener('chat-search-finished', finish);
      scroller.removeEventListener('chat-find-open', openFind);
      scroller.removeEventListener('chat-find-close', closeFind);
      setSearch(undefined);
      setLocalFind(false);
    };
  }, [scroller, isActive, takeControl]);

  useEffect(() => {
    if (
      !search ||
      search.target ||
      !isActive ||
      isLoadingOlderHistory ||
      olderHistoryError ||
      historyPageError
    )
      return;
    let cancelled = false;
    void (async () => {
      if (search.source) {
        for (const message of messages) {
          if (scanned.current.has(message.id)) continue;
          const texts =
            message.role === 'user'
              ? [message.content]
              : message.role === 'assistant'
                ? message.segments.flatMap((part) =>
                    part.kind === 'text' ? [part.text] : [],
                  )
                : [];
          for (const text of texts) {
            if ((await hashSearchSource(text)) === search.source.hash) {
              if (!cancelled) {
                setSearch({ ...search, target: message.id });
                jump(message.id);
              }
              return;
            }
            if (cancelled) return;
          }
          scanned.current.add(message.id);
        }
      }
      if (cancelled) return;
      if (search.source && !localFind) onVisibleMessagesChange?.(visibleIds);
      const missing = historyPages.find(
        (page) =>
          !page.loaded &&
          (!search.source ||
            page.messageIds.some((id) => !scanned.current.has(id))),
      );
      if (missing) {
        onLoadHistoryPage?.(missing);
        return;
      }
      if (hasOlderHistory) {
        onLoadOlderHistory?.();
        return;
      }
      if (search.source) setSearch(undefined);
      else setSearch({ ...search, target: ids[0] });
    })().catch((error: unknown) => {
      console.warn('[MessageList] search navigation failed', error);
      if (!cancelled) setSearch(undefined);
    });
    return () => {
      cancelled = true;
    };
  }, [
    search,
    isActive,
    messages,
    historyPages,
    hasOlderHistory,
    isLoadingOlderHistory,
    olderHistoryError,
    historyPageError,
    onLoadHistoryPage,
    onLoadOlderHistory,
    ids,
    jump,
    visibleIds,
    onVisibleMessagesChange,
    localFind,
  ]);

  // A turn asked for on opening that the loaded history does not reach yet:
  // read older pages until it shows, then go to it. A history that fails,
  // or ends without it and with no turn running here, leaves the list where
  // the opening put it.
  useEffect(() => {
    if (!soughtTurn || !isActive || isLoadingOlderHistory) return;
    const turnStart = firstOfTurn(ids, byId, historyPages, soughtTurn);
    if (turnStart) {
      jump(turnStart);
      setMarkedMessage(turnStart);
      setSoughtTurn(undefined);
    } else if (!hasOlderHistory || olderHistoryError) {
      // The whole history holds no such turn: it is the one still running
      // here, when there is one.
      const liveStart = olderHistoryError
        ? undefined
        : firstUnsettled(messages);
      if (liveStart) {
        jump(liveStart);
        setMarkedMessage(liveStart);
      }
      setSoughtTurn(undefined);
    } else {
      onLoadOlderHistory?.();
    }
  }, [
    soughtTurn,
    isActive,
    isLoadingOlderHistory,
    ids,
    byId,
    historyPages,
    messages,
    hasOlderHistory,
    olderHistoryError,
    onLoadOlderHistory,
    jump,
  ]);

  // The mark on the turn the list opened on fades by itself, counted from
  // when the message is there to be seen: a row of an evicted page is a
  // placeholder until its page is read again, and a hidden list shows none.
  const markedIsShown =
    markedMessage !== undefined && isActive && byId.has(markedMessage);
  useEffect(() => {
    if (!markedIsShown) return;
    const timer = setTimeout(() => setMarkedMessage(undefined), TURN_MARK_MS);
    return () => clearTimeout(timer);
  }, [markedIsShown, markedMessage]);

  const {
    sendingSince,
    showResponse,
    pendingAssistantId,
    streamingAssistantId,
  } = responseState(messages, isLoading, !!stopping);
  const renderMessage = (_index: number, id: string) => {
    const message = byId.get(id);
    const next = byId.get(ids[_index - first + 1] ?? '');
    if (!message)
      return (
        <div
          data-chat-message-id={id}
          data-chat-row-loading
          className={`flex items-center overflow-hidden ${CONTENT_INSET}`}
          style={{ height: heights.current.get(id) ?? 120 }}
          aria-busy="true"
        >
          <StaticPlaceholder />
        </div>
      );
    // The turn the list opened on is marked on the message that opens it.
    const opensMarkedTurn = message.role === 'user' && id === markedMessage;
    const failure = failedMessageActions(message);
    const remove = failure?.remove;
    return (
      <div
        data-chat-message-id={id}
        data-chat-opened-turn={opensMarkedTurn ? '' : undefined}
        className={`flow-root pb-1 ${CONTENT_INSET}`}
      >
        {message.role === 'user' && superseded.has(id) ? null : message.role ===
          'user' ? (
          <>
            <UserMessage
              content={message.content}
              isFirst={id === ids[0] && (!readingLab || !hasOlderHistory)}
              quotedComments={message.quotedComments}
              inputKind={message.inputKind}
              inkInterpretation={message.inkInterpretation}
              attachments={message.attachments}
              selectedNodeIds={message.selectedNodeIds}
              selectedStrokeIds={message.selectedStrokeIds}
              invokedSkills={message.invokedSkills}
              marked={opensMarkedTurn}
            />
            {failure ? (
              <StatusMessage
                status="error"
                detail={
                  message.deliveryError
                    ? t('chat.sendRejected', { reason: message.deliveryError })
                    : t('chat.sendNotDelivered')
                }
                onRetry={
                  failure?.retry && onRetry ? () => onRetry(message) : undefined
                }
                removeDisabled={stopping}
                onRemove={
                  onRemoveFailed && remove
                    ? () => onRemoveFailed(...remove)
                    : undefined
                }
              />
            ) : null}
          </>
        ) : message.role === 'assistant' ? (
          <AIMessage
            messageId={id}
            segments={message.segments}
            isStreaming={id === streamingAssistantId}
            renderMermaid={id !== pendingAssistantId}
            endStatus={next?.role === 'status' ? next.status : undefined}
            hideActions={hideAIActions}
            enableComments={isActive}
          />
        ) : (
          <StatusMessage
            status={message.status}
            detail={message.detail}
            onRetry={
              onRetry &&
              (() => {
                // The row's own message, which is not always the latest one.
                const sent = messages
                  .slice(0, messages.indexOf(message))
                  .filter((candidate) => candidate.role === 'user')
                  .at(-1);
                if (sent?.role === 'user') onRetry(sent);
              })
            }
          />
        )}
      </div>
    );
  };

  const pageError = historyPageError ?? olderHistoryError;
  const showScrollLoading =
    !pageError && !isHistoryLoading && (seekLoading || visibleMissing);
  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      {pageError ? (
        <div className="pointer-events-none absolute inset-x-3 top-2 z-10 flex justify-center">
          <ToastCard
            role="alert"
            tone="danger"
            message={pageError}
            action={
              onRetryHistory && {
                label: t('messages.retry'),
                onClick: onRetryHistory,
              }
            }
          />
        </div>
      ) : null}
      {isLoadingOlderHistory && !showScrollLoading ? (
        <div
          role="status"
          className="bg-surface text-fg-muted pointer-events-none absolute top-2 left-1/2 z-10 -translate-x-1/2 rounded-md px-3 py-1 text-center text-xs"
        >
          {t('chat.loadingEarlierTurns')}
        </div>
      ) : null}
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Keyboard handlers extend native scrolling to unloaded history. */}
      <div
        ref={attachScroller}
        role="log"
        aria-label={t('messages.listLabel')}
        aria-live="off"
        data-chat-thread-root
        data-chat-thread-id={threadId}
        data-chat-virtual-search={search ? true : undefined}
        data-chat-has-older={hasOlderHistory || undefined}
        data-chat-history-loading={
          isHistoryLoading ||
          isLoadingOlderHistory ||
          (search && !search.target) ||
          undefined
        }
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- The conversation viewport supports native keyboard scrolling.
        tabIndex={0}
        className="huabu-scrollbar [container-type:size] min-h-0 flex-1 [scrollbar-gutter:stable] overflow-x-hidden overflow-y-auto [overflow-anchor:none]"
        onScroll={() => {
          if (!scroller) return;
          updateVisibleLoading();
          const distance = Math.abs(scroller.scrollTop - lastScrollTop.current);
          lastScrollTop.current = scroller.scrollTop;
          // Streaming can restart placement indefinitely. Refresh navigation
          // without replacing the scroll target or persisting a transient bookmark.
          if (
            isActive &&
            positioning.current &&
            bottomRequest.current &&
            scroller.clientHeight
          ) {
            const row = captureMessageListScrollAnchor(scroller, 'message');
            if (row) updateReadingRow(row);
          }
          if (!ready.current || !isActive) return;
          if (
            allowHistoryLoad.current &&
            !placementRequest.current &&
            !positioning.current &&
            performance.now() >= anchorCorrectionUntil.current &&
            scroller.clientHeight > 0 &&
            distance >= scroller.clientHeight
          )
            setSeekLoading(true);
          const nowAtBottom = isMessageListNearBottom(scroller);
          atBottom.current = nowAtBottom;
          updateAway();
          reportLatestVisible();
          if (nowAtBottom) setHasNew(false);
          saveAnchor();
          if (scroller.scrollTop < 200) loadOlder();
        }}
        onWheelCapture={(event) => {
          if (event.deltaY < 0 || !following.current) takeControl();
          if (event.deltaY < 0) loadOlder();
        }}
        onTouchStartCapture={(event) => {
          takeControl();
          touchY.current =
            event.touches.length === 1 ? event.touches[0]?.clientY : undefined;
        }}
        onTouchMoveCapture={(event) => {
          const nextY =
            event.touches.length === 1 ? event.touches[0]?.clientY : undefined;
          if (
            nextY !== undefined &&
            touchY.current !== undefined &&
            nextY > touchY.current
          )
            loadOlder();
          touchY.current = nextY;
        }}
        onPointerDownCapture={(event) => {
          takeControl();
          scrollbarDragging.current = event.target === scroller;
        }}
        onKeyDownCapture={takeControl}
        onKeyDown={(event) => {
          if (
            !event.defaultPrevented &&
            ['ArrowUp', 'PageUp', 'Home'].includes(event.key) &&
            event.target instanceof HTMLElement &&
            !event.target.closest(
              'input, textarea, select, [contenteditable="true"]',
            )
          )
            loadOlder();
        }}
      >
        {showScrollLoading ? (
          <div className="pointer-events-none sticky top-0 z-10 h-0">
            <div
              data-chat-scroll-loading={seekLoading || undefined}
              data-chat-loading-indicator
              className={`${seekLoading ? 'bg-surface' : ''} absolute inset-x-0 top-0 flex h-[100cqh] items-center justify-center`}
            >
              <span className="bg-surface rounded-md px-3 py-1">
                <Loading
                  variant="spinner"
                  layout="inline"
                  message={t('status.loading')}
                />
              </span>
            </div>
          </div>
        ) : null}
        {materializeSearch ? (
          ids.map((id, index) => (
            <div key={id}>{renderMessage(first + index, id)}</div>
          ))
        ) : scroller ? (
          <Virtuoso
            ref={list}
            components={VIRTUAL_COMPONENTS}
            context={rowContext}
            scrollSeekConfiguration={scrollSeekConfiguration}
            customScrollParent={scroller}
            data={ids}
            firstItemIndex={first}
            computeItemKey={(_index, id) => id}
            defaultItemHeight={120}
            totalListHeightChanged={setListHeight}
            increaseViewportBy={{ top: 400, bottom: 400 }}
            // A tall reply can consume the entire pixel buffer. Keep adjacent
            // activity, prompt and reply rows warm across the reading seam.
            // The lab also retains the old prompt past three incoming pairs.
            minOverscanItemCount={readingLab ? { top: 3, bottom: 7 } : 3}
            followOutput={false}
            rangeChanged={setRange}
            startReached={loadOlder}
            itemContent={renderMessage}
          />
        ) : null}
        {showResponse ? (
          <div ref={responseRow} className={CONTENT_INSET}>
            <div className="ml-1 px-4 py-2 empty:hidden">
              {sendingSince !== undefined ? (
                <WaitingForAIStatus
                  key={messages.at(-1)?.id}
                  since={sendingSince}
                />
              ) : (
                <ThinkingIndicator />
              )}
            </div>
          </div>
        ) : null}
        {isHistoryLoading && !ids.length ? (
          <div className={`py-2 ${CONTENT_INSET}`}>
            <Loading variant="skeleton" layout="bare" />
          </div>
        ) : null}
        {/* Keep the tail clear of the floating controls without changing scroll height as they toggle. */}
        {ids.length > 0 ? <div aria-hidden="true" className="h-10" /> : null}
      </div>
      {!isHistoryLoading && !isLoading && ids.length === 0 ? (
        <div
          className="text-fg-subtle pointer-events-none absolute inset-0 flex items-center justify-center px-6 text-center text-xs"
          data-chat-empty-disclaimer
        >
          {t('chat.aiContentDisclaimer')}
        </div>
      ) : null}
      <div className="absolute bottom-2 left-1/2 z-10 flex w-max max-w-full -translate-x-1/2 items-center gap-2 px-2">
        {previousQuestion && !showScrollLoading ? (
          <Button
            variant="outline"
            shape="pill"
            tone="neutral"
            size="field"
            iconOnly
            title={t('chat.previousQuestion')}
            aria-label={t('chat.previousQuestion')}
            className="h-8 text-xs shadow-sm"
            onClick={() => {
              scroller?.focus({ preventScroll: true });
              takeControl();
              jump(previousQuestion);
            }}
          >
            <ArrowUp aria-hidden="true" />
          </Button>
        ) : null}
        {readingLab && isActive && !showScrollLoading && questions.size ? (
          <ReadingNavigation
            questions={questions}
            current={
              readingRow
                ? ids
                    .slice(0, ids.indexOf(readingRow.id) + 1)
                    .findLast((id) => questions.has(id))
                : undefined
            }
            canReturn={!!returnTo && ids.includes(returnTo.messageId)}
            onNavigate={(id) => {
              if (!scroller || !ids.includes(id)) return;
              const bookmark = captureMessageListScrollAnchor(scroller, 'line');
              if (!bookmark) return;
              scroller.focus({ preventScroll: true });
              takeControl();
              setReturnTo(bookmark);
              jump(id);
            }}
            onBack={() => {
              if (!returnTo || !ids.includes(returnTo.messageId)) return;
              scroller?.focus({ preventScroll: true });
              takeControl();
              jump(returnTo.messageId, returnTo);
              setReturnTo(undefined);
            }}
          />
        ) : null}
        {away ? (
          <Button
            variant="outline"
            shape="pill"
            tone="neutral"
            size="field"
            iconOnly={!hasNew}
            title={t('chat.backToBottom')}
            aria-label={t(hasNew ? 'chat.newMessage' : 'chat.backToBottom')}
            className="h-8 text-xs shadow-sm"
            onClick={() => {
              scroller?.focus({ preventScroll: true });
              following.current = true;
              jump();
            }}
          >
            {hasNew ? t('chat.newMessage') : null}
            <ArrowDown aria-hidden="true" />
          </Button>
        ) : null}
      </div>
    </div>
  );
}
