// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useEffect, useRef, useState } from 'react';

import { nodeRevisionOf } from '@huabu/shared/canvas-engine';

import { SelectionCommentAction } from '@/components/Messages/SelectionCommentAction';
import { MilkdownFloatingToolbar } from '@/components/Milkdown/MilkdownFloatingToolbar';

import type { MilkdownInstance } from '@/components/Milkdown';
import type { RefObject } from 'react';

export function NoteCommentActions({
  editor,
  surfaceRef,
  canvasId,
  nodeId,
  mode,
  onEditingChange,
}: {
  editor: MilkdownInstance | null;
  surfaceRef: RefObject<HTMLElement | null>;
  canvasId: string;
  nodeId: string;
  mode: 'edit' | 'selection';
  /** True from pressing Comment until the form closes. */
  onEditingChange?: (editing: boolean) => void;
}) {
  const [editingComment, setEditingComment] = useState(false);
  // Switching the Note to raw Markdown unmounts this with a form still open;
  // the owner must not be left believing a comment is being written.
  const onEditingChangeRef = useRef(onEditingChange);
  onEditingChangeRef.current = onEditingChange;
  useEffect(() => () => onEditingChangeRef.current?.(false), []);
  const readSelection = () => {
    const selection = editor?.getTextSelection();
    const rect = editor?.getSelectionClientRect();
    if (!editor || !selection || !rect) return null;
    return {
      selection: {
        ...selection,
        position: { x: rect.right, y: rect.bottom },
      },
      source: {
        kind: 'note' as const,
        canvasId,
        nodeId,
        snapshotRevision: nodeRevisionOf({ content: editor.getMarkdown() }),
      },
    };
  };
  return (
    <>
      <MilkdownFloatingToolbar
        instance={editor}
        surfaceRef={surfaceRef}
        mode={mode}
        suspended={editingComment}
        conversationActions={
          <SelectionCommentAction
            canvasId={canvasId}
            onEditingChange={(editing) => {
              setEditingComment(editing);
              onEditingChange?.(editing);
            }}
            capture={() => {
              const captured = readSelection();
              return captured
                ? {
                    quote: captured.selection.text,
                    contextBefore: captured.selection.contextBefore,
                    contextAfter: captured.selection.contextAfter,
                    source: captured.source,
                  }
                : null;
            }}
            onDismiss={() => window.getSelection()?.removeAllRanges()}
          />
        }
      />
    </>
  );
}
