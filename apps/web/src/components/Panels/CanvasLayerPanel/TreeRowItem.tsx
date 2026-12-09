// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import clsx from 'clsx';
import { ChevronDown, ChevronRight, FileWarning, Plus } from 'lucide-react';
import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { isKeyboardInteractiveTarget } from '../../../hooks/shortcuts/isKeyboardInteractiveTarget';
import { Button } from '../../Common/Button';
import { TextInput } from '../../Common/TextInput';
import { Tooltip } from '../../Common/Tooltip';
import {
  SIDEBAR_ROW_ACTION_CLASS,
  SIDEBAR_ROW_ICON_CLASS,
  SIDEBAR_ROW_INSET_CLASS,
  SIDEBAR_ROW_SELECTED_FOREGROUND_CLASS,
  SIDEBAR_ROW_SURFACE_CLASS,
  sidebarRowBackground,
} from '../sidebarRowStyles';

import type { DraggableSyntheticListeners } from '@dnd-kit/core';
import type { ReactNode } from 'react';

const ROW_INSET_PX = 8;
const TREE_INDENT_PX = 20;

export interface TreeRowItemProps extends React.HTMLAttributes<HTMLDivElement> {
  depth: number;
  icon: ReactNode;
  label: string;

  // Visual states
  isSelected?: boolean;
  isHighlighted?: boolean;
  isDragging?: boolean;
  isDragActive?: boolean;
  missingFileLabel?: string;
  trailing?: ReactNode;
  /** Bumping this number starts renaming the row, as F2 does. */
  renameRequest?: number;

  // Frame/Group specific
  isCollapsible?: boolean;
  isCollapsed?: boolean;
  onToggleCollapse?: () => void;

  // External (not-yet-imported) markdown file: greys out the row,
  // disables rename, and shows a hover "add to canvas" button.
  isExternal?: boolean;
  onImport?: () => void;

  /**
   * Live drop indicator shown during a layer-panel drag-over:
   *
   *   - `'before'` → thin `bg-info` caret on the row's TOP edge
   *     (insert above). Caret's `left` offset reflects
   *     `dropIntentDepth`.
   *   - `'after'`  → same caret on the row's BOTTOM edge (insert
   *     below).
   *   - `'into'` → NO caret. A collapsed Frame gets a solid info
   *     outline; an expanded Frame uses an indented insertion caret
   *     supplied as `'after'` by the drop resolver.
   *
   * `null` means no indicator. Set by `CanvasLayerTree` from its
   * `dnd-kit` `onDragOver` handler.
   */
  dropIntent?: 'before' | 'after' | 'into' | null;

  /**
   * Hierarchy depth the caret should anchor to — usually the depth of
   * the future parent's children at this slot. The caret's left offset
   * matches the content inset of a row at that depth. This makes it "live inside"
   * the destination frame: a deeper caret = nested deeper. When the
   * dragged node would land at top-level, pass `0`. Only meaningful
   * when `dropIntent` is `'before'` or `'after'`. Defaults to `depth`.
   */
  dropIntentDepth?: number;

  /**
   * Marks the destination parent. Only collapsed Frames draw a solid
   * outline; expanded Frames rely on their insertion caret.
   */
  isIntoFrameHighlight?: boolean;

  // Interaction overrides
  onClick?: (e: React.MouseEvent) => void;
  onDoubleClick?: (e: React.MouseEvent) => void;

  // Editing functionality
  editable?: boolean;
  /**
   * Called when the user commits a rename. May be sync or async, and may
   * return `false` (or resolve to `false`) to signal that the rename was
   * rejected (e.g. by a backend collision check). When rejected the
   * editor exits and the displayed label reverts to `label`.
   */
  onRename?: (newName: string) => void | boolean | Promise<boolean | void>;

  // DnD refs and props
  forwardedRef?: React.Ref<HTMLDivElement>;
  dndListeners?: DraggableSyntheticListeners;
}

export const TreeRowItem = React.memo(
  ({
    depth,
    icon,
    label,
    isSelected,
    isHighlighted,
    isDragging,
    isDragActive = false,
    missingFileLabel,
    trailing,
    renameRequest = 0,
    isCollapsible = false,
    isCollapsed = false,
    onToggleCollapse,
    isExternal = false,
    onImport,
    onClick,
    onDoubleClick,
    onKeyDown,
    editable = false,
    onRename,
    dropIntent = null,
    dropIntentDepth,
    isIntoFrameHighlight = false,
    forwardedRef,
    dndListeners,
    style,
    className,
    ...rest
  }: TreeRowItemProps) => {
    const { t } = useTranslation();
    const [isEditing, setIsEditing] = useState(false);
    const [editValue, setEditValue] = useState(label);
    const inputRef = useRef<HTMLInputElement>(null);

    useEffect(() => {
      setEditValue(label);
    }, [label]);

    // Double-click activates the row the way the panel defines it (an
    // external row imports); renaming is F2 on the focused row, the same as
    // on a Preview tab.
    const handleDoubleClick = (e: React.MouseEvent) => {
      // A double-click while renaming selects a word; it must not activate the
      // row, which would move focus away and commit the draft.
      if (isEditing) return;
      if (isExternal) {
        e.stopPropagation();
        onImport?.();
        return;
      }
      onDoubleClick?.(e);
    };

    const canRename = editable && !isExternal;
    const handledRenameRequest = useRef(renameRequest);
    useEffect(() => {
      if (renameRequest === handledRenameRequest.current) return;
      handledRenameRequest.current = renameRequest;
      if (!canRename) return;
      setEditValue(label);
      setIsEditing(true);
      // `label` and `canRename` are read as of the request, not re-run on.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [renameRequest]);
    const handleRowKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (
        canRename &&
        e.key === 'F2' &&
        e.target === e.currentTarget &&
        !isEditing
      ) {
        e.preventDefault();
        e.stopPropagation();
        setEditValue(label);
        setIsEditing(true);
        return;
      }
      onKeyDown?.(e);
    };

    const handleSave = () => {
      if (editValue.trim() && editValue !== label) {
        const result = onRename?.(editValue.trim());
        // Reset the local edit value to the persisted label whenever the
        // parent rejects the rename (sync `false` or resolved `false`).
        // The editor closes either way; the label prop will rerun the
        // `useEffect(setEditValue(label))` sync above on next render.
        if (result instanceof Promise) {
          void result.then((accepted) => {
            if (accepted === false) setEditValue(label);
          });
        } else if (result === false) {
          setEditValue(label);
        }
      }
      setIsEditing(false);
    };

    const handleKeyDown = (e: React.KeyboardEvent) => {
      if (e.key !== 'Enter' && e.key !== 'Escape') return;
      // The field is about to unmount; hand focus back to the row so F2 and
      // the arrow keys keep working. A blur commit leaves focus where it went.
      const row = e.currentTarget.closest<HTMLElement>('[role="treeitem"]');
      if (e.key === 'Enter') {
        handleSave();
      } else {
        setEditValue(label);
        setIsEditing(false);
      }
      requestAnimationFrame(() => row?.focus({ preventScroll: true }));
    };

    const handleToggleCollapse = (e: React.MouseEvent) => {
      e.stopPropagation();
      onToggleCollapse?.();
    };

    const handleImport = (e: React.MouseEvent) => {
      e.stopPropagation();
      onImport?.();
    };

    const bgColor = sidebarRowBackground({
      selected: isSelected,
      highlighted: isHighlighted,
      dragActive: isDragActive,
    });

    const mergedStyle: React.CSSProperties = {
      ...style,
      zIndex: isDragging ? 999 : 'auto',
      position: 'relative',
    };

    const canStartDrag = (target: EventTarget) =>
      !isEditing && !isExternal && !isKeyboardInteractiveTarget(target);

    return (
      // eslint-disable-next-line jsx-a11y/no-static-element-interactions
      <div
        ref={forwardedRef}
        style={mergedStyle}
        data-layer-dragging={isDragging || undefined}
        onMouseDown={(event) => {
          if (canStartDrag(event.target)) {
            dndListeners?.onMouseDown?.(event);
          }
        }}
        onTouchStart={(event) => {
          if (canStartDrag(event.target)) {
            dndListeners?.onTouchStart?.(event);
          }
        }}
        onClick={onClick}
        onDoubleClick={handleDoubleClick}
        onKeyDown={handleRowKeyDown}
        aria-keyshortcuts={canRename ? 'F2' : undefined}
        className={clsx(
          'group/sidebar-row bg-surface flex h-8.5 w-full items-center outline-none',
          SIDEBAR_ROW_INSET_CLASS,
          isDragging ? 'cursor-grabbing' : 'cursor-pointer',
          className,
        )}
        {...rest}
      >
        {/* The caret follows the destination depth. Collapsed Frames use
            a solid outline instead; expanded Frames use this caret. */}
        {(dropIntent === 'before' || dropIntent === 'after') && (
          <span
            className={clsx(
              'pointer-events-none absolute right-2 z-10 h-0',
              dropIntent === 'before' ? 'top-0' : 'bottom-0',
            )}
            style={{
              left:
                ROW_INSET_PX * 2 + (dropIntentDepth ?? depth) * TREE_INDENT_PX,
            }}
            aria-hidden
          >
            <span className="bg-info absolute inset-x-0 top-1/2 h-0.5 -translate-y-1/2 rounded-full" />
          </span>
        )}
        <div
          style={{ paddingLeft: ROW_INSET_PX + depth * TREE_INDENT_PX }}
          className={clsx(
            'group group-focus-visible/sidebar-row:ring-info flex h-8 w-full min-w-0 items-center gap-2 px-2 text-sm font-normal group-focus-visible/sidebar-row:ring-2 group-focus-visible/sidebar-row:ring-inset',
            SIDEBAR_ROW_SURFACE_CLASS,
            bgColor,
            isCollapsible &&
              isCollapsed &&
              (dropIntent === 'into' || isIntoFrameHighlight) &&
              'outline-info outline-1 -outline-offset-1 outline-solid',
          )}
        >
          {/* Chevron — always reserves space to keep sibling indentation stable */}
          <span className="flex h-6 w-4 shrink-0 items-center justify-center">
            {isCollapsible && (
              <Button
                variant="ghost"
                iconOnly
                size="sm"
                onClick={handleToggleCollapse}
                className="text-fg-subtle min-w-4 p-0! hover:bg-transparent!"
                aria-label={
                  isCollapsed ? t('actions.expand') : t('actions.collapse')
                }
                aria-expanded={!isCollapsed}
              >
                {isCollapsed ? (
                  <ChevronRight className="h-3! w-3!" />
                ) : (
                  <ChevronDown className="h-3! w-3!" />
                )}
              </Button>
            )}
          </span>

          {/* Node type icon */}
          <span
            className={clsx(
              'pointer-events-none flex shrink-0 items-center',
              isSelected && !isEditing
                ? SIDEBAR_ROW_SELECTED_FOREGROUND_CLASS
                : SIDEBAR_ROW_ICON_CLASS,
            )}
          >
            {icon}
          </span>

          {/* Label (editable or static) */}
          {isEditing ? (
            <TextInput
              ref={inputRef}
              name="layer-name"
              autoComplete="off"
              // Rename is entered deliberately; focus must follow.
              autoFocus
              aria-label={label}
              value={editValue}
              onChange={(e) => setEditValue(e.target.value)}
              onBlur={handleSave}
              onKeyDown={handleKeyDown}
              onClick={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
              onMouseDown={(e) => e.stopPropagation()}
              className="focus:border-info focus:ring-info-light h-6 w-full min-w-0 flex-1 px-1 py-0 text-sm font-normal focus:ring-2"
            />
          ) : (
            <span
              className={clsx(
                'min-w-0 flex-1 truncate select-none',
                isSelected
                  ? SIDEBAR_ROW_SELECTED_FOREGROUND_CLASS
                  : isExternal
                    ? 'text-fg-subtle italic'
                    : 'text-fg-default',
              )}
            >
              {label}
            </span>
          )}

          {/* Action buttons on the right */}
          <div className="ml-auto flex shrink-0 items-center gap-1">
            {trailing}
            {missingFileLabel && (
              <Tooltip content={missingFileLabel}>
                <span
                  role="img"
                  aria-label={missingFileLabel}
                  className="text-warning-fg inline-flex"
                >
                  <FileWarning className="h-3.5 w-3.5" />
                </span>
              </Tooltip>
            )}
            {isExternal && onImport && (
              <Button
                variant="ghost"
                iconOnly
                size="sm"
                onClick={handleImport}
                className={SIDEBAR_ROW_ACTION_CLASS}
                title={t('layers.addToCanvas')}
                aria-label={t('layers.addToCanvas')}
              >
                <Plus />
              </Button>
            )}
          </div>
        </div>
      </div>
    );
  },
);

TreeRowItem.displayName = 'TreeRowItem';
