// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useTranslation } from 'react-i18next';

import {
  renameSpaceTitle,
  useSpaceRenameAccess,
} from '@/components/Nodes/spacePreview/spaceRename';
import useCanvasStore from '@/store/canvasStore';
import { useWorkspaceStore } from '@/store/workspaceStore';

import { toast } from '../../Common/Toast';

/**
 * Why a Space row rename failed, worded for a row editor that has already
 * closed (the card's messages assume its editor stays open with the draft).
 */
const SPACE_ROW_RENAME_ERROR_KEY = {
  conflict: 'layers.spaceRenameConflict',
  changed: 'layers.spaceRenameChanged',
  failed: 'layers.spaceRenameFailed',
} as const;

/**
 * Inline rename of a node's row, the same in the Layers and Topics panels. A
 * Space shortcut's name is its target Space's title, so it goes through the
 * shared Space rename and only for people allowed to; any other node renames
 * its own label.
 */
export function useNodeRowRename(node: {
  id: string;
  type?: string;
  data: Record<string, unknown>;
}): { editable: boolean; rename: (newName: string) => Promise<boolean> } {
  const { t } = useTranslation();
  const tryRename = useCanvasStore((state) => state.tryRename);
  const isSpaceRow = node.type === 'spacePreview';
  const spaceTarget =
    isSpaceRow && typeof node.data.targetCanvasId === 'string'
      ? node.data.targetCanvasId
      : '';
  const canRenameSpace = useSpaceRenameAccess(
    spaceTarget,
    isSpaceRow && spaceTarget !== '',
  );

  const rename = async (newName: string): Promise<boolean> => {
    if (!isSpaceRow) return tryRename('node', node.id, newName);
    // `editable` only gates entering edit mode, so a rename opened before the
    // permission was lost is stopped here.
    if (!canRenameSpace) return false;
    const result = await renameSpaceTitle(
      spaceTarget,
      newName,
      useWorkspaceStore.getState().spaceTitles[spaceTarget] ?? null,
    );
    if (!result.ok) {
      toast(t(SPACE_ROW_RENAME_ERROR_KEY[result.reason]), { tone: 'warning' });
    }
    return result.ok;
  };

  return { editable: isSpaceRow ? canRenameSpace : true, rename };
}
