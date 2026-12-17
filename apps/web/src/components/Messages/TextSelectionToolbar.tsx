// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useState } from 'react';

import { cn } from '@/components/Common/cn';
import { FloatingToolbar } from '@/components/Common/FloatingToolbar';
import { Popover } from '@/components/Common/Popover';
import { usePressSettledIsNotMouse } from '@/hooks/useInputMode';
import { copyToClipboard } from '@/utils/io/clipboard';
import { releaseAnchor } from '@/utils/pointerAnchor';
import { resolveDockBoundary } from '@/utils/selectionDock';

import { FragmentSelectionActions } from './AIMessage/FragmentSelectionActions';
import { SelectionCommentAction } from './SelectionCommentAction';

import type { QuotedComment } from '@huabu/shared';
import type { ReactNode } from 'react';

export function TextSelectionToolbar({
  canvasId,
  threadId,
  quote,
  position,
  selectionRect,
  boundary,
  onDismiss,
  onSaveAsNote,
  saveAsNoteDisabled,
  children,
  onBegin,
  onEditingChange,
}: {
  canvasId: string;
  threadId?: string;
  quote: Omit<QuotedComment, 'comment'>;
  position: { x: number; y: number };
  selectionRect?: DOMRect;
  boundary?: HTMLElement | null;
  onDismiss: () => void;
  onSaveAsNote?: () => void;
  saveAsNoteDisabled?: boolean;
  children?: ReactNode;
  onBegin?: () => void;
  onEditingChange?: (editing: boolean) => void;
}) {
  const [editingComment, setEditingComment] = useState(false);
  const docked = usePressSettledIsNotMouse();
  const effectiveBoundary = docked ? resolveDockBoundary(boundary) : boundary;
  return (
    <Popover
      position={position}
      referenceRect={docked ? undefined : releaseAnchor(selectionRect)}
      dock={docked ? { avoidRect: selectionRect } : undefined}
      placement="bottom-start"
      offset={{ x: 0, y: 8 }}
      boundary={effectiveBoundary}
      onDismiss={onDismiss}
      className={cn(
        'selection-context-toolbar border-0 bg-transparent p-0 shadow-none',
        docked && 'flex-nowrap items-center',
      )}
    >
      <div
        role="presentation"
        className="contents"
        onPointerDown={onBegin}
        onKeyDown={onBegin}
      >
        {children || (quote.quote && onSaveAsNote) ? (
          <FloatingToolbar
            className={cn(
              'canvas-context-toolbar',
              editingComment && 'invisible',
            )}
            onMouseDown={(event) => event.preventDefault()}
          >
            {children}
            {quote.quote && onSaveAsNote ? (
              <FragmentSelectionActions
                onCopy={() => copyToClipboard(quote.quote)}
                onCopied={onDismiss}
                onSaveAsNote={onSaveAsNote}
                saveAsNoteDisabled={saveAsNoteDisabled}
              />
            ) : null}
          </FloatingToolbar>
        ) : null}
        {quote.quote ? (
          <FloatingToolbar
            className={cn(
              'canvas-context-toolbar',
              editingComment && 'invisible',
            )}
          >
            <SelectionCommentAction
              canvasId={canvasId}
              threadId={threadId}
              boundary={boundary}
              capture={() => quote}
              selectionRect={selectionRect}
              onDismiss={onDismiss}
              onEditingChange={(editing) => {
                setEditingComment(editing);
                onEditingChange?.(editing);
              }}
            />
          </FloatingToolbar>
        ) : null}
      </div>
    </Popover>
  );
}
