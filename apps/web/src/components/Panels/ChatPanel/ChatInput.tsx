// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { ArrowUp, CornerDownRight, Square } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { createStore } from 'zustand/vanilla';

import { uploadImage, uploadPdf } from '@/api/artifact';
import { POPOVER_SURFACE_CLASS } from '@/components/Common/Popover';
import { toast } from '@/components/Common/Toast';
import { NodeMentionMenu } from '@/components/Nodes/shared/NodeMentionMenu';
import { useAutoSizeTextArea } from '@/hooks/useAutoSizeTextArea';
import { useChatSession } from '@/hooks/useChatSession';
import {
  selectThreadMessages,
  selectThreadPendingAttachments,
  selectThreadQuotedComments,
  useChatStore,
} from '@/store/chatStore';
import { usePanelStore } from '@/store/panelStore';
import {
  attachNodesToChatThread,
  hasChatNodesDragData,
  readChatNodesDragData,
} from '@/utils/io/chatNodeDrop';
import { pageLifecycle } from '@/utils/pageLifecycle';

import { ChatContextSources } from './ChatContextSources';
import { ContextUsageRing } from './ContextUsageRing';
import { QuotedCommentDraft } from './QuotedCommentDraft';
import { SessionUsage } from './SessionUsage';
import { SlashCommandMenu } from './SlashCommandMenu';
import { useNodeMentionTypeahead } from './useNodeMentionTypeahead';
import { useSlashCommandTypeahead } from './useSlashCommandTypeahead';
import { Button } from '../../Common/Button';

import type { SessionUsageProps } from './SessionUsage';
import type { DraftAttachment } from '@/store/chatStore';
import type {
  AgentMode,
  AvailableCommand,
  ChatAttachment,
  QuotedComment,
} from '@huabu/shared';

export interface ChatInputProps {
  value: string;
  onChange: (value: string) => void;
  /**
   * `steer` is set by Cmd/Ctrl+Enter: while a turn runs, interrupt it and send
   * this message next instead of queueing it behind.
   */
  onSubmit: (e: React.FormEvent, mode: AgentMode, steer?: boolean) => void;
  /** Reports a persistent composer mutation to the owning preview surface. */
  onCommit?: () => void;
  onStop: () => void;
  isStreaming?: boolean;
  /** Submit a snapshot to the thread queue instead of starting a turn. */
  queueSubmission?: boolean;
  /** Current built-in mode. Affects placeholder + the value submitted to `onSubmit`. */
  mode: AgentMode;
  /**
   * Slash commands the bound external agent advertised via
   * `available_commands_update`. Empty when the binding is internal,
   * the agent has not pushed yet, or the agent simply exposes no
   * slash commands. The typeahead popover is suppressed in those
   * cases so the user doesn't see an empty menu.
   */
  slashCommands?: AvailableCommand[];
  /**
   * True while the ACP slash-command list is being (re)fetched. Lets
   * the typeahead show a loading affordance on a cold agent spawn
   * instead of suppressing the menu entirely.
   */
  slashLoading?: boolean;
  /**
   * Called on the rising edge of "user wants the slash menu" — i.e.
   * the textarea transitions from "doesn't look like a slash" to
   * "starts with `/<letter>` and caret sits in that token". The
   * receiver (`useAcpSlashCommands.refreshIfStale`) decides whether
   * a fetch is actually due via its own TTL gate, so this can be
   * fired liberally.
   *
   * Fires regardless of whether `slashCommands` is currently empty
   * so an empty list caused by a missed push can recover the moment
   * the user signals intent.
   */
  onSlashMenuIntent?: () => void;
  /**
   * Optional slot rendered at the left of the toolbar (before the
   * `ContextUsageRing`). Used by ChatPanel to mount the ACP session
   * selectors (mode / model / config options) when the bound agent
   * advertises any. Hidden by simply passing nothing.
   */
  acpSelectorsSlot?: React.ReactNode;
  /**
   * Slot rendered at the very left of the toolbar, before
   * `acpSelectorsSlot`. ChatPanel mounts the inline `AgentSelector`
   * here so picking / displaying the thread's agent sits right under
   * the text the user is typing.
   */
  agentSelectorSlot?: React.ReactNode;
  /** External Agent observations; absence retains the built-in context display. */
  sessionUsage?: SessionUsageProps;
  /** Active node shown in the other Preview split group. */
  adjacentNodeSourceId?: string;
  /** Space canvas ID owning `adjacentNodeSourceId`. */
  adjacentNodeSourceCanvasId?: string;
  disabled?: boolean;
  submitDisabled?: boolean;
  placeholder?: string;
  /**
   * When true, the change-review card is attached directly above the
   * input, so the input flattens its top corners to merge into one
   * connected box.
   */
  connectedTop?: boolean;
}

/** Long enough that Cmd+C, Cmd+V and other quick chords never flash the button. */
const STEER_CHORD_HOLD_MS = 150;

export const ChatInput = ({
  value,
  onChange,
  onSubmit,
  onCommit,
  onStop,
  isStreaming = false,
  queueSubmission = false,
  mode,
  slashCommands = [],
  slashLoading = false,
  onSlashMenuIntent,
  acpSelectorsSlot,
  agentSelectorSlot,
  sessionUsage,
  adjacentNodeSourceId,
  adjacentNodeSourceCanvasId,
  disabled = false,
  submitDisabled = false,
  placeholder,
  connectedTop = false,
}: ChatInputProps) => {
  const { t } = useTranslation();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const historyIndexRef = useRef(-1);
  const draftRef = useRef<{ text: string; quotedComments: QuotedComment[] }>({
    text: '',
    quotedComments: [],
  });
  // True once Cmd/Ctrl has been held alone for a moment: the send button then
  // shows that Enter now steers instead of queueing.
  const [chordHeld, setChordHeld] = useState(false);
  const chordTimerRef = useRef<number | undefined>(undefined);
  const releaseChord = useCallback(() => {
    window.clearTimeout(chordTimerRef.current);
    chordTimerRef.current = undefined;
    setChordHeld(false);
  }, []);
  // Released anywhere: clicking the previewing button moves focus off the
  // textarea, so the key coming up is not seen there.
  useEffect(() => {
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Meta' || e.key === 'Control') releaseChord();
    };
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', releaseChord);
    return () => {
      window.clearTimeout(chordTimerRef.current);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', releaseChord);
    };
  }, [releaseChord]);
  const formRef = useRef<HTMLFormElement | null>(null);
  const handleChordKeyDown: React.KeyboardEventHandler = (e) => {
    const isChordKey = e.key === 'Meta' || e.key === 'Control';
    const otherModifier = e.shiftKey || e.altKey;
    if (!isChordKey || otherModifier || e.nativeEvent.isComposing) {
      // Any other key means a chord is under way: it runs, the preview goes.
      releaseChord();
    } else if (!e.repeat && chordTimerRef.current === undefined) {
      chordTimerRef.current = window.setTimeout(
        () => setChordHeld(true),
        STEER_CHORD_HOLD_MS,
      );
    }
  };
  const focusComposer = useCallback(() => {
    textareaRef.current?.focus({ preventScroll: true });
  }, []);
  useAutoSizeTextArea(textareaRef, value);

  // Pending attachments belong to the thread this composer is sending to.
  const {
    threadId,
    ownerCanvasId: canvasId,
    canvasId: presentationCanvasId,
    conversationView,
  } = useChatSession();
  const anchorNodeId = conversationView?.conversationOwner.nodeId;
  const canDropSceneNodes = Boolean(!disabled && canvasId);
  const quotedComments = useChatStore((state) =>
    selectThreadQuotedComments(state, threadId),
  );
  const updateQuotedComment = useChatStore(
    (state) => state.updateQuotedComment,
  );
  const removeQuotedComment = useChatStore(
    (state) => state.removeQuotedComment,
  );
  const setQuotedComments = useChatStore((state) => state.setQuotedComments);
  const hasUnfinishedUploads = useChatStore((state) =>
    selectThreadPendingAttachments(state, threadId).some((item) => item.upload),
  );
  const isSubmitDisabled =
    disabled ||
    submitDisabled ||
    hasUnfinishedUploads ||
    (!value.trim() && quotedComments.length === 0) ||
    quotedComments.some((item) => !item.comment.trim());
  const [isDragOver, setIsDragOver] = useState(false);

  // Focus the textarea when a surface asks for *this* thread's composer.
  // Keyed on a nonce so repeated requests re-fire even without an
  // intervening blur.
  const focusRequest = usePanelStore((s) => s.focusChatInputRequest);
  const focusNonce =
    focusRequest?.threadId === threadId ? focusRequest.nonce : null;
  useEffect(() => {
    if (focusNonce === null) return;
    // Defer to the next frame so the panel has finished expanding and the
    // textarea is mounted + interactive before we move focus to it.
    const raf = requestAnimationFrame(() => {
      const ta = textareaRef.current;
      if (!ta) return;
      ta.focus({ preventScroll: true });
      const len = ta.value.length;
      ta.selectionStart = len;
      ta.selectionEnd = len;
    });
    return () => cancelAnimationFrame(raf);
  }, [focusNonce]);

  // ── Slash-command typeahead ──────────────────────────────────────
  //
  // All slash-related state (caret tracking, Esc-dismiss, activation
  // parsing, keyboard handling, command insertion) lives in the
  // hook. ChatInput only forwards events to it and renders the menu
  // when `slash.slashState` is non-null.
  const slash = useSlashCommandTypeahead({
    value,
    onChange,
    textareaRef,
    slashCommands,
    loading: slashLoading,
    onSlashMenuIntent,
  });
  const mention = useNodeMentionTypeahead({
    value,
    onChange,
    onCommit,
    textareaRef,
    disabled,
  });
  const syncCaret = () => {
    slash.syncCaret();
    mention.syncCaret();
  };

  const attachFile = useCallback(
    async (file: File, retry?: DraftAttachment) => {
      if (!canvasId) return;
      const { addPendingAttachment, replacePendingAttachment } =
        useChatStore.getState();
      const attachment: ChatAttachment = file.type.startsWith('image/')
        ? {
            type: 'image',
            source: 'upload',
            label: file.name || t('chat.attachmentFallbackImage'),
          }
        : file.type === 'application/pdf'
          ? {
              type: 'pdf',
              source: 'upload',
              label: file.name || t('chat.attachmentFallbackPdf'),
              filename: file.name,
            }
          : {
              type: 'file',
              source: 'upload',
              label: file.name || t('chat.attachmentFallbackFile'),
              filename: file.name,
            };
      // Byte events should update only this chip, not persist the entire chat store.
      const progress = createStore<number | null>(() => null);
      const pending = { ...attachment, upload: { file, progress } };
      if (retry) replacePendingAttachment(threadId, retry, pending);
      else {
        addPendingAttachment(threadId, pending);
        onCommit?.();
      }
      try {
        await pageLifecycle.run('importing', async () => {
          if (
            attachment.type === 'file' &&
            (file.type.startsWith('text/') ||
              /\.(md|txt|csv|json|xml|yaml|yml|log)$/i.test(file.name))
          ) {
            attachment.content = await file.text();
          }
          const upload = attachment.type === 'pdf' ? uploadPdf : uploadImage;
          attachment.url = await upload(file, canvasId, progress.setState);
          replacePendingAttachment(threadId, pending, attachment);
        });
      } catch (err) {
        console.error('Failed to upload file:', err);
        replacePendingAttachment(threadId, pending, {
          ...pending,
          upload: { file, progress: null },
        });
      }
    },
    [canvasId, onCommit, t, threadId],
  );

  // Handle paste — upload pasted images/files as attachments
  const handlePaste = useCallback(
    (e: React.ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;

      for (const item of items) {
        if (item.kind !== 'file') continue;
        const file = item.getAsFile();
        if (!file) continue;
        e.preventDefault();
        void attachFile(file);
      }
    },
    [attachFile],
  );

  // Handle drag-and-drop
  const handleDragOver = useCallback(
    (e: React.DragEvent) => {
      if (hasChatNodesDragData(e.dataTransfer)) {
        if (!canDropSceneNodes) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        setIsDragOver(true);
        return;
      }
      e.preventDefault();
      setIsDragOver(true);
    },
    [canDropSceneNodes],
  );

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    if (
      e.relatedTarget instanceof Node &&
      e.currentTarget.contains(e.relatedTarget)
    ) {
      return;
    }
    setIsDragOver(false);
  }, []);

  const handleDrop = useCallback(
    async (e: React.DragEvent) => {
      e.preventDefault();
      setIsDragOver(false);
      const nodePayload = readChatNodesDragData(e.dataTransfer);
      if (nodePayload) {
        if (!canDropSceneNodes || !canvasId) return;
        try {
          const attached = await attachNodesToChatThread({
            threadId,
            canvasId,
            sourceCanvasId: nodePayload.canvasId,
            nodeIds: nodePayload.nodeIds,
            anchorNodeId,
            onCommit,
          });
          if (attached > 0) {
            focusComposer();
          }
        } catch (error) {
          toast(error instanceof Error ? error.message : String(error), {
            tone: 'danger',
          });
        }
        return;
      }
      const files = e.dataTransfer?.files;
      if (!files) return;
      for (const file of files) {
        void attachFile(file);
      }
    },
    [
      anchorNodeId,
      attachFile,
      canDropSceneNodes,
      canvasId,
      focusComposer,
      onCommit,
      threadId,
    ],
  );

  // Dynamic placeholder based on mode
  const currentPlaceholder =
    canvasId !== presentationCanvasId
      ? t('remoteConversation.placeholder')
      : mode === 'operate'
        ? t('chat.operatePlaceholder')
        : (placeholder ?? t('chat.inputPlaceholder'));

  // Handle Enter key for submission and ArrowUp/ArrowDown for prompt history
  const submitFromKeyboard = (e: React.KeyboardEvent) => {
    if (isStreaming && !queueSubmission) return;
    if (isSubmitDisabled) return;

    e.preventDefault();
    historyIndexRef.current = -1;
    onSubmit(e, mode, (e.metaKey || e.ctrlKey) && isStreaming);
  };

  const handleKeyDown: React.KeyboardEventHandler<HTMLTextAreaElement> = (
    e,
  ) => {
    handleChordKeyDown(e);
    if (disabled) return;
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    if (mention.handleKeyDown(e)) return;

    // Slash menu owns ArrowUp/Down/Tab/Enter/Esc while open; bail
    // out the moment it consumes the event so submission and history
    // nav below don't also fire.
    if (slash.handleKeyDown(e)) return;

    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      const ta = textareaRef.current;
      if (!ta) return;
      const atStart = ta.selectionStart === 0 && ta.selectionEnd === 0;
      const atEnd = ta.selectionStart === ta.value.length;
      if (
        (e.key === 'ArrowUp' && atStart) ||
        (e.key === 'ArrowDown' && atEnd)
      ) {
        const history = selectThreadMessages(useChatStore.getState(), threadId)
          .filter((m) => m.role === 'user')
          .map((m) => ({
            text: m.content,
            quotedComments: m.quotedComments ?? [],
          }));
        if (history.length === 0) return;

        e.preventDefault();
        if (e.key === 'ArrowUp') {
          if (historyIndexRef.current === -1)
            draftRef.current = { text: value, quotedComments };
          const next = Math.min(
            historyIndexRef.current + 1,
            history.length - 1,
          );
          historyIndexRef.current = next;
          const previous = history[history.length - 1 - next];
          onChange(previous.text);
          setQuotedComments(threadId, previous.quotedComments);
          requestAnimationFrame(() => {
            ta.selectionStart = 0;
            ta.selectionEnd = 0;
          });
        } else {
          if (historyIndexRef.current <= -1) return;
          const next = historyIndexRef.current - 1;
          historyIndexRef.current = next;
          const previous =
            next < 0 ? draftRef.current : history[history.length - 1 - next];
          onChange(previous.text);
          setQuotedComments(threadId, previous.quotedComments);
        }
        return;
      }
    }

    if (e.key !== 'Enter') return;
    if (e.shiftKey) return;
    submitFromKeyboard(e);
  };

  // While the chord is held on a busy thread, the send button steers.
  const steerPreview =
    chordHeld && isStreaming && queueSubmission && !isSubmitDisabled;

  // Handle form submission
  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if ((!isStreaming || queueSubmission) && !isSubmitDisabled) {
      onSubmit(e, mode, steerPreview ? true : undefined);
    }
  };

  return (
    <div
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <form ref={formRef} onSubmit={handleSubmit} className="w-full">
        <div
          data-chat-input-surface
          data-chat-drop-thread-id={canDropSceneNodes ? threadId : undefined}
          data-chat-drop-canvas-id={
            canDropSceneNodes && canvasId ? canvasId : undefined
          }
          data-chat-drop-anchor-node-id={
            canDropSceneNodes ? anchorNodeId : undefined
          }
          className={`group/composer focus-within:border-info focus-within:ring-info-bg data-[chat-pointer-drop-over=true]:bg-info-bg relative border px-3 pt-3 pb-2 transition-colors focus-within:ring-2 ${connectedTop ? 'rounded-t-none rounded-b-2xl' : 'rounded-2xl'} ${isDragOver ? 'border-edge-default bg-info-bg' : 'border-edge-default bg-surface'}`}
        >
          {mention.open ? (
            <NodeMentionMenu
              mention={mention}
              className={`${POPOVER_SURFACE_CLASS} absolute bottom-full left-0 z-50 mb-2 w-full max-w-sm`}
            />
          ) : null}
          <ChatContextSources
            key={threadId}
            onRetry={(file, attachment) => {
              focusComposer();
              void attachFile(file, attachment);
            }}
            adjacentNodeSourceId={adjacentNodeSourceId}
            adjacentNodeSourceCanvasId={adjacentNodeSourceCanvasId}
            onCommit={onCommit}
            onActionComplete={focusComposer}
          />

          {quotedComments.length > 0 ? (
            <div
              className="mb-3 flex max-h-80 flex-col gap-2 overflow-auto overscroll-contain"
              role="group"
              aria-label={t('messages.quotedComments')}
            >
              {quotedComments.map((comment, index) => (
                <QuotedCommentDraft
                  key={comment.draftId}
                  comment={comment}
                  markKey={comment.draftId}
                  disabled={disabled}
                  onChange={(text) => {
                    updateQuotedComment(threadId, index, text);
                    onCommit?.();
                  }}
                  onRemove={() => {
                    removeQuotedComment(threadId, index);
                    onCommit?.();
                    focusComposer();
                  }}
                  onKeyboardEditEnd={focusComposer}
                  onKeyboardSend={(event) => {
                    submitFromKeyboard(event);
                    focusComposer();
                  }}
                />
              ))}
            </div>
          ) : null}

          <div className="relative">
            <textarea
              ref={textareaRef}
              name="agent-message"
              autoComplete="off"
              aria-label={currentPlaceholder}
              aria-autocomplete="list"
              aria-controls={mention.open ? mention.menuId : undefined}
              aria-activedescendant={mention.activeOptionId}
              value={value}
              onChange={(e) => {
                onChange(e.target.value);
                // Caret reads must run AFTER onChange so the slash
                // activation parser sees the committed value.
                syncCaret();
              }}
              onKeyDown={handleKeyDown}
              onKeyUp={syncCaret}
              onClick={syncCaret}
              onSelect={syncCaret}
              onFocus={mention.onFocus}
              onBlur={(e) => {
                // Focus moving to a control of this composer, the send button
                // being clicked, keeps the preview the click is made on.
                if (
                  !(
                    e.relatedTarget instanceof Node &&
                    formRef.current?.contains(e.relatedTarget)
                  )
                )
                  releaseChord();
                mention.onBlur();
              }}
              onCompositionStart={mention.onCompositionStart}
              onCompositionEnd={mention.onCompositionEnd}
              onPaste={handlePaste}
              placeholder={currentPlaceholder}
              disabled={disabled}
              rows={2}
              className="text-fg-default placeholder:text-fg-muted max-h-[10lh] min-h-[2lh] w-full resize-none overflow-y-auto overscroll-contain bg-transparent text-sm focus:outline-none disabled:cursor-not-allowed max-md:text-base"
            />
            {!mention.open && slash.slashState && (
              <SlashCommandMenu
                ref={slash.slashMenuRef}
                commands={slashCommands}
                filter={slash.slashState.filter}
                loading={slash.slashState.loading}
                onSelect={slash.acceptSlashCommand}
              />
            )}
          </div>

          {/* ACP selectors and send / stop stay separate from source context. */}
          <div className="flex items-center justify-between gap-3">
            {/* The selectors' own 6px padding sits left of the text edge so
                their icons line up with the field. */}
            <div className="-ml-1.5 flex min-w-0 flex-1 items-center overflow-hidden">
              {acpSelectorsSlot}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {isStreaming ? (
                <Button
                  variant="solid"
                  shape="pill"
                  iconOnly
                  size="md"
                  type="button"
                  title={t('chat.stopGenerating')}
                  onClick={(event) => {
                    event.preventDefault();
                    onStop();
                  }}
                  aria-label={t('chat.stop')}
                  className="size-7 p-1"
                >
                  <Square />
                </Button>
              ) : null}
              {!isStreaming || queueSubmission ? (
                <Button
                  variant="solid"
                  shape="pill"
                  iconOnly
                  size="md"
                  type="submit"
                  title={t(
                    steerPreview
                      ? 'chat.steerNowHint'
                      : queueSubmission
                        ? 'chat.addToQueueHint'
                        : 'chat.sendMessage',
                  )}
                  disabled={isSubmitDisabled}
                  aria-label={t(
                    steerPreview
                      ? 'chat.steerNow'
                      : queueSubmission
                        ? 'chat.addToQueue'
                        : 'chat.send',
                  )}
                  className="size-7 p-1"
                >
                  {steerPreview ? <CornerDownRight /> : <ArrowUp />}
                </Button>
              ) : null}
            </div>
          </div>
        </div>

        {/* Agent and context usage sit below the input box. */}
        {/* The row lines up with the input box's outer edges: each control's
            own horizontal padding hangs outside so the avatar and the usage
            label, not their hover surfaces, meet the box's left and right. */}
        <div className="mt-1 flex items-center justify-between gap-3">
          <div className="-ml-1.5 flex min-w-0 flex-1 items-center overflow-hidden">
            {agentSelectorSlot}
          </div>
          <span
            className={`inline-flex shrink-0 items-center ${sessionUsage ? '-mr-2.5' : ''}`}
          >
            {sessionUsage ? (
              <SessionUsage
                key={JSON.stringify([canvasId, threadId])}
                {...sessionUsage}
              />
            ) : (
              <ContextUsageRing isStreaming={isStreaming} />
            )}
          </span>
        </div>
      </form>
    </div>
  );
};
