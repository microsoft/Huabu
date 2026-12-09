// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { MoreHorizontal } from 'lucide-react';
import { useCallback, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import useCanvasStore from '@/store/canvasStore';
import { useWorkspaceStore } from '@/store/workspaceStore';
import { openNodePreview } from '@/utils/activateNodeTarget';
import { revealNodesOnCanvas } from '@/utils/canvasViewport';

import { Button } from '../../Common/Button';
import { DropdownMenu, DropdownMenuItem } from '../../Common/DropdownMenu';
import { MENU_SEPARATOR_CLASS } from '../../Common/menuStyles';
import { SIDEBAR_ROW_ACTION_CLASS } from '../sidebarRowStyles';

export interface NodeRowMenu {
  /** Spread on the row: a right-click opens the menu. */
  rowProps: { onContextMenu: (event: React.MouseEvent) => void };
  /** The menu key (or Shift+F10) on the focused row; true when it was one. */
  handleKeyDown: (event: React.KeyboardEvent) => boolean;
  /** The row's "…" button with the menu behind it. */
  trailing: ReactNode;
  /** Bumped by the menu's Rename; the row starts editing when it changes. */
  renameRequest: number;
}

/**
 * The actions menu of a node row, the same in the Layers and Topics panels:
 * open and keep the Preview, locate on the canvas, rename, move to another
 * Space, delete. A right-click or the menu key opens it, as does its "…"
 * button; acting on a row outside the selection selects that row first, and an
 * action on a selected row covers the whole selection.
 */
export function useNodeRowMenu(
  node: { id: string; type?: string; data: Record<string, unknown> },
  options: { label: string; canRename: boolean },
): NodeRowMenu {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [renameRequest, setRenameRequest] = useState(0);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const isWorld = useCanvasStore(
    (state) => state.canvasId === useWorkspaceStore.getState().worldCanvasId,
  );

  const openMenu = useCallback(() => {
    const state = useCanvasStore.getState();
    if (!state.nodes.some((n) => n.id === node.id && n.selected)) {
      state.selectNodes([node.id], false);
    }
    setOpen(true);
  }, [node.id]);

  const selectedIds = () =>
    useCanvasStore
      .getState()
      .nodes.filter((n) => n.selected)
      .map((n) => n.id);

  // Locate and Move need the Canvas, which Studio and fullscreen Preview unmount.
  const canvasMounted = useCanvasStore((state) =>
    Boolean(state.rfInstance && state.canvasWrapper),
  );

  // The menu renders in a portal whose clicks still bubble to the row through
  // React; the row must not take them as its own click.
  const run = (action: () => void) => (event: React.MouseEvent) => {
    event.stopPropagation();
    setOpen(false);
    action();
  };

  const locate = () => {
    const state = useCanvasStore.getState();
    const ids = selectedIds();
    if (state.rfInstance && state.canvasWrapper && ids.length > 0) {
      revealNodesOnCanvas(state.rfInstance, state.canvasWrapper, ids, 400);
    }
  };

  const trailing = (
    <DropdownMenu
      floating
      aria-label={options.label}
      placement="bottom-start"
      open={open}
      onOpenChange={(next) => (next ? openMenu() : setOpen(false))}
      triggerWrapperClassName="flex shrink-0"
      trigger={
        <Button
          ref={triggerRef}
          variant="ghost"
          size="sm"
          iconOnly
          title={t('layers.rowActions', { name: options.label })}
          className={
            open
              ? 'min-h-5! min-w-5! p-0.5!'
              : `min-h-5! min-w-5! p-0.5! ${SIDEBAR_ROW_ACTION_CLASS} [@media(hover:none)]:opacity-100`
          }
          onClick={(event) => event.stopPropagation()}
        >
          <MoreHorizontal />
        </Button>
      }
    >
      <div onContextMenu={(event) => event.preventDefault()}>
        <DropdownMenuItem
          onClick={run(() =>
            openNodePreview(node, { transient: false, userInitiated: true }),
          )}
        >
          {t('layers.openAndKeep')}
        </DropdownMenuItem>
        {canvasMounted && (
          <DropdownMenuItem onClick={run(locate)}>
            {t('layers.locateOnCanvas')}
          </DropdownMenuItem>
        )}
        {options.canRename && (
          <DropdownMenuItem
            shortcut="F2"
            onClick={run(() => setRenameRequest((n) => n + 1))}
          >
            {t('layers.renameRow')}
          </DropdownMenuItem>
        )}
        <div role="separator" className={MENU_SEPARATOR_CLASS} />
        {!isWorld && canvasMounted && (
          <DropdownMenuItem
            onClick={run(() =>
              // Anchored on the row's button, which outlives the menu.
              useCanvasStore
                .getState()
                .setMoveSelectionDialogOpen(true, triggerRef.current),
            )}
          >
            {t('moveSelection.action')}
          </DropdownMenuItem>
        )}
        <DropdownMenuItem
          onClick={run(() =>
            useCanvasStore.getState().deleteNodes(selectedIds()),
          )}
        >
          {t('actions.delete')}
        </DropdownMenuItem>
      </div>
    </DropdownMenu>
  );

  return {
    rowProps: {
      onContextMenu: (event) => {
        // A rename field keeps its native menu.
        if (event.target instanceof HTMLInputElement) return;
        event.preventDefault();
        event.stopPropagation();
        openMenu();
      },
    },
    handleKeyDown: (event) => {
      if (event.target !== event.currentTarget) return false;
      if (
        event.key === 'ContextMenu' ||
        (event.shiftKey && event.key === 'F10')
      ) {
        event.preventDefault();
        event.stopPropagation();
        openMenu();
        return true;
      }
      return false;
    },
    trailing,
    renameRequest,
  };
}
