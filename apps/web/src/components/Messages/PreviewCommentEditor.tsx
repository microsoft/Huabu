// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { ChevronDown, ChevronRight } from 'lucide-react';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/Common/Button';
import { cn } from '@/components/Common/cn';
import {
  DropdownMenu,
  DropdownMenuItem,
} from '@/components/Common/DropdownMenu';
import { SpaceAssistantIcon } from '@/components/Common/SpaceAssistantIcon';
import { SpaceAssistantMenuItem } from '@/components/Common/SpaceAssistantMenuItem';
import { toast } from '@/components/Common/Toast';
import {
  retainedRequestId,
  sendToSpaceAssistant,
} from '@/components/Panels/Canvas/spaceAssistantDispatch';
import {
  commentDestinationTitle,
  useCommentDestination,
} from '@/hooks/useCommentDestination';
import { getDefaultAgentBinding } from '@/store/acpProfilesStore';
import { selectThreadLastAction, useChatStore } from '@/store/chatStore';
import { useSpaceAssistantEnabled } from '@/store/spaceAssistantStore';
import { useSpaceCanWrite } from '@/store/spaceDocumentStore';

import { FragmentCommentPopover } from './AIMessage/FragmentCommentPopover';
import {
  revealQuotedCommentDraft,
  sendQuotedCommentDirect,
} from './quotedCommentNotification';

import type { FragmentCommentSelection } from './AIMessage/FragmentCommentPopover';
import type { QuotedComment } from '@huabu/shared';

export interface PreviewCommentCapture {
  selection: FragmentCommentSelection;
  source: NonNullable<QuotedComment['source']>;
}

export function PreviewCommentEditor({
  capture,
  boundary,
  onDismiss,
}: {
  capture: PreviewCommentCapture;
  boundary?: HTMLElement | null;
  onDismiss: () => void;
}) {
  const { t } = useTranslation();
  const target = useCommentDestination(
    capture.source.canvasId,
    'nodeId' in capture.source ? capture.source.nodeId : undefined,
  );
  const [stagingError, setStagingError] = useState(false);
  const canWrite = useSpaceCanWrite(capture.source.canvasId || null);
  // The Space Assistant is a destination for a Space the person can write to;
  // a preview with none has no Space to send to.
  const spaceAssistantOffered =
    useSpaceAssistantEnabled() && !!capture.source.canvasId && canWrite;
  const [toSpace, setToSpace] = useState(false);
  // A comment is on its way to the Space Assistant: the form is not edited meanwhile.
  const [sending, setSending] = useState(false);
  // Kept for a comment sent again after an answer was lost.
  const spaceRequest = useRef<{ key: string; id: string } | null>(null);
  const spaceChosen = toSpace && spaceAssistantOffered;
  const [open, setOpen] = useState(false);
  const staged = useRef(false);
  const titleFor = (item: (typeof target.candidates)[number]) =>
    commentDestinationTitle(
      item,
      target.candidates,
      t('messages.commentUntitledDestination'),
    );
  const isCrossSpaceSelected = Boolean(
    target.destination?.canvasId &&
    target.destination.canvasId !== capture.source.canvasId,
  );
  const selected = !isCrossSpaceSelected
    ? target.candidates.find(
        (item) =>
          item.nodeId === target.destination?.nodeId &&
          item.threadId === target.destination.threadId,
      )
    : undefined;
  const selectedOther = isCrossSpaceSelected
    ? target.otherSpaceCandidates.find(
        (item) =>
          item.canvasId === target.destination?.canvasId &&
          item.nodeId === target.destination.nodeId &&
          item.threadId === target.destination.threadId,
      )
    : undefined;
  const label = spaceChosen
    ? t('spaceAssistant.name')
    : selected
      ? titleFor(selected)
      : selectedOther
        ? `${selectedOther.title || t('messages.commentUntitledDestination')} · ${selectedOther.spaceTitle?.trim() || t('canvasList.untitled')}`
        : t(
            target.loading
              ? 'messages.commentDestinationLoading'
              : target.destination
                ? 'messages.commentDestinationUnavailable'
                : 'messages.commentChooseDestination',
          );
  const normalizeSource = (ownerCanvasId: string) =>
    capture.source.kind === 'file-reference' &&
    !capture.source.canvasId &&
    ownerCanvasId
      ? { ...capture.source, canvasId: ownerCanvasId }
      : capture.source;
  /** Send the comment to the Space Assistant, which picks or starts the Agent. */
  const sendSpace = (comment: string) => {
    // A form kept across a Space or Workspace visit change must not send its quote.
    if (!target.scopeValid) {
      setStagingError(true);
      return;
    }
    let agentBinding;
    try {
      agentBinding = getDefaultAgentBinding();
    } catch (failure) {
      toast(failure instanceof Error ? failure.message : String(failure), {
        tone: 'danger',
      });
      return;
    }
    const { source } = capture;
    staged.current = true;
    setSending(true);
    spaceRequest.current = retainedRequestId(
      spaceRequest.current,
      JSON.stringify([capture.selection.text, source, comment]),
    );
    void sendToSpaceAssistant({
      canvasId: source.canvasId,
      requestId: spaceRequest.current.id,
      turn: {
        inputKind: 'text',
        content: '',
        quotedComments: [
          {
            quote: capture.selection.text,
            contextBefore: capture.selection.contextBefore,
            contextAfter: capture.selection.contextAfter,
            comment,
            source,
          },
        ],
      },
      sourceNodeIds: 'nodeId' in source && source.nodeId ? [source.nodeId] : [],
      agentBinding,
    }).then((accepted) => {
      // The form stays until the Server has the message.
      if (accepted) onDismiss();
      else {
        staged.current = false;
        setSending(false);
      }
    });
  };
  return (
    <FragmentCommentPopover
      boundary={boundary}
      selection={capture.selection}
      onDismiss={onDismiss}
      addDisabled={!spaceChosen && (!target.available || target.loading)}
      sendOnly={spaceChosen}
      busy={sending}
      onAdd={(comment) => {
        if (!comment.trim() || staged.current) return;
        if (spaceChosen) return sendSpace(comment);
        const view = target.resolve();
        if (!view) {
          setStagingError(true);
          return;
        }
        staged.current = true;
        useChatStore
          .getState()
          .addQuotedComment(view.conversationOwner.threadId, {
            quote: capture.selection.text,
            contextBefore: capture.selection.contextBefore,
            contextAfter: capture.selection.contextAfter,
            comment,
            source: normalizeSource(view.conversationOwner.canvasId),
          });
        target.rememberStaged(view.conversationOwner.threadId);
        onDismiss();
        revealQuotedCommentDraft({ kind: 'agent', view, title: label });
      }}
      onSend={(comment) => {
        if (!comment.trim() || staged.current) return;
        if (spaceChosen) return sendSpace(comment);
        const view = target.resolve();
        if (!view) {
          setStagingError(true);
          return;
        }
        const { threadId, canvasId: ownerCanvasId } = view.conversationOwner;
        const destination = { kind: 'agent' as const, view, title: label };
        staged.current = true;
        target.rememberStaged(threadId);
        onDismiss();
        void sendQuotedCommentDirect({
          session: {
            threadId,
            canvasId: capture.source.canvasId || ownerCanvasId,
            ownerCanvasId,
            conversationView: view,
          },
          mode: selectThreadLastAction(useChatStore.getState(), threadId),
          quotedComment: {
            quote: capture.selection.text,
            contextBefore: capture.selection.contextBefore,
            contextAfter: capture.selection.contextAfter,
            comment,
            source: normalizeSource(ownerCanvasId),
          },
          destination,
        });
      }}
    >
      <DropdownMenu
        aria-label={t('messages.commentChooseDestination')}
        open={open}
        onOpenChange={setOpen}
        trigger={
          <Button
            variant="ghost"
            size="sm"
            className="max-w-full"
            title={label}
            data-popover-dismiss-ignore=""
          >
            {spaceChosen ? <SpaceAssistantIcon /> : null}
            <span className="truncate">{label}</span>
            <ChevronDown className="size-3 shrink-0" />
          </Button>
        }
      >
        {spaceAssistantOffered ? (
          <SpaceAssistantMenuItem
            selected={spaceChosen}
            onSelect={() => {
              setToSpace(true);
              setStagingError(false);
              setOpen(false);
            }}
          />
        ) : null}
        {target.candidates.map((item) => (
          <DropdownMenuItem
            key={item.nodeId}
            title={titleFor(item)}
            disabled={!item.available}
            aria-current={
              !spaceChosen &&
              !isCrossSpaceSelected &&
              target.destination?.nodeId === item.nodeId &&
              target.destination.threadId === item.threadId
                ? 'true'
                : undefined
            }
            onClick={() => {
              setToSpace(false);
              target.choose({ nodeId: item.nodeId, threadId: item.threadId });
              setStagingError(false);
              setOpen(false);
            }}
          >
            {titleFor(item)}
          </DropdownMenuItem>
        ))}
        {!target.candidates.length && !target.hasOtherSpaces ? (
          <p role="status" className="text-fg-muted px-3 py-2 text-xs">
            {t('messages.commentNoDestinations')}
          </p>
        ) : null}
        {target.hasOtherSpaces ? (
          <>
            <Button
              variant="ghost"
              size="sm"
              data-testid="preview-comment-other-spaces-toggle"
              aria-expanded={target.otherSpacesExpanded}
              className={cn(
                'text-fg-muted flex w-full items-center justify-start gap-1.5 px-3 py-1.5 text-xs',
                target.candidates.length > 0 && 'mt-2',
              )}
              onClick={() => target.toggleOtherSpaces()}
            >
              {target.otherSpacesExpanded ? (
                <ChevronDown className="size-3.5 shrink-0" />
              ) : (
                <ChevronRight className="size-3.5 shrink-0" />
              )}
              <span className="min-w-0 flex-1 truncate text-left">
                {t('toolbar.inkAgentPicker.otherSpaceConversations')}
                {target.otherSpaceCandidates.length > 0
                  ? ` (${target.otherSpaceCandidates.length})`
                  : ''}
              </span>
            </Button>
            {target.otherSpacesExpanded ? (
              target.otherSpacesLoading &&
              target.otherSpaceCandidates.length === 0 ? (
                <p role="status" className="text-fg-muted px-3 py-2 text-xs">
                  {t('messages.commentDestinationLoading')}
                </p>
              ) : target.otherSpaceCandidates.length === 0 ? (
                <p role="status" className="text-fg-muted px-3 py-2 text-xs">
                  {t('messages.commentNoDestinations')}
                </p>
              ) : (
                target.otherSpaceCandidates.map((item) => {
                  const itemSpace =
                    item.spaceTitle?.trim() || t('canvasList.untitled');
                  const itemTitle = `${item.title || t('messages.commentUntitledDestination')} · ${itemSpace}`;
                  return (
                    <DropdownMenuItem
                      key={`${item.canvasId}:${item.nodeId}`}
                      title={itemTitle}
                      disabled={!item.available}
                      aria-current={
                        !spaceChosen &&
                        isCrossSpaceSelected &&
                        target.destination?.canvasId === item.canvasId &&
                        target.destination.nodeId === item.nodeId &&
                        target.destination.threadId === item.threadId
                          ? 'true'
                          : undefined
                      }
                      onClick={() => {
                        setToSpace(false);
                        target.choose({
                          canvasId: item.canvasId,
                          nodeId: item.nodeId,
                          threadId: item.threadId,
                        });
                        setStagingError(false);
                        setOpen(false);
                      }}
                    >
                      {itemTitle}
                    </DropdownMenuItem>
                  );
                })
              )
            ) : null}
          </>
        ) : null}
      </DropdownMenu>
      {target.error ? (
        <div role="alert" className="text-danger text-xs">
          {t('messages.commentDestinationFailed')}
          <Button variant="ghost" size="sm" onClick={target.retry}>
            {t('messages.commentRetry')}
          </Button>
        </div>
      ) : null}
      {target.temporary ? (
        <p role="status" className="text-fg-muted text-xs">
          {t('messages.commentTemporaryDestination')}
        </p>
      ) : null}
      {!target.scopeValid ||
      (stagingError && spaceChosen) ||
      (!spaceChosen &&
        (stagingError || (target.destination && !target.available))) ? (
        <p role="alert" className="text-danger text-xs">
          {t('messages.commentDestinationUnavailable')}
        </p>
      ) : null}
    </FragmentCommentPopover>
  );
}
