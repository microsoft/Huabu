// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { Check, Info, Pencil, X } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { useWorkspaceStore } from '../../store/workspaceStore';
import { Button } from '../Common/Button';
import { cn } from '../Common/cn';
import { TextInput } from '../Common/TextInput';
import { toast } from '../Common/Toast';
import { Tooltip } from '../Common/Tooltip';

import type { WorkspaceDescriptor } from '../../api/workspace';
import type { TFunction } from 'i18next';

/**
 * The one list of named Workspaces (`capabilities.namedWorkspaces`), shared by
 * the first-run guide and Settings' Home folder page. Each row shows the
 * Workspace's name, the caller's role and Space count when the server sends
 * them, marks the current one, and offers rename where the caller may manage
 * it. What choosing a row does is the host's.
 *
 * Folder Workspaces (Disk "Home folder" mode) are listed by Settings' Home
 * folder page itself; they are known by path, not by name.
 */

/**
 * Whether the person's own lists show it by default: Workspaces of their own
 * and those shared with them. Another person's Workspace an administrator
 * reaches only through that role (`adminAccessOnly`) is left out, unless it
 * is the current one, so the person still sees where they are.
 */
export function isOwnWorkspace(workspace: WorkspaceDescriptor): boolean {
  return workspace.active || !workspace.adminAccessOnly;
}

/**
 * The detail line's parts, such as `role: "Owner"` and `spaces: "8 Spaces"`;
 * either is left out when the server did not send it.
 */
export function workspaceDetail(
  t: TFunction,
  workspace: Pick<WorkspaceDescriptor, 'role' | 'spaceCount'>,
): { role?: string; spaces?: string } {
  return {
    role:
      workspace.role === undefined
        ? undefined
        : workspace.role === null
          ? t('workspace.sharedSpacesOnly')
          : t(`people.role.${workspace.role}`),
    spaces:
      workspace.spaceCount === undefined
        ? undefined
        : t('canvasList.canvasCount', { count: workspace.spaceCount }),
  };
}

type Density = 'compact' | 'comfortable';

/** The row's face: initial tile, name, detail line and the current mark. */
function WorkspaceRowFace({
  workspace,
  density,
}: {
  workspace: WorkspaceDescriptor;
  density: Density;
}) {
  const { t } = useTranslation();
  const { role, spaces } = workspaceDetail(t, workspace);
  // Another person's Workspace, reached as the administrator: the role is
  // theirs by that office, which the (i) explains on hover.
  const adminNote = workspace.adminAccessOnly
    ? t('workspace.adminAccessNote')
    : null;
  const comfortable = density === 'comfortable';
  return (
    <>
      <span
        aria-hidden
        className={cn(
          'flex shrink-0 items-center justify-center rounded-lg font-semibold',
          comfortable ? 'size-9 text-sm' : 'size-7 text-xs',
          workspace.active
            ? 'bg-info-bg text-info-fg'
            : 'bg-hover text-fg-muted',
        )}
      >
        {[...workspace.name.trim()][0]?.toLocaleUpperCase() ?? '?'}
      </span>
      <span className="flex min-w-0 flex-1 flex-col text-left">
        <span
          className={cn(
            'text-fg-default truncate',
            comfortable ? 'text-sm font-semibold' : 'text-sm font-medium',
          )}
        >
          {workspace.name}
        </span>
        {(role || spaces) && (
          <span className="text-fg-subtle flex min-w-0 items-center text-xs">
            {role && <span className="shrink-0">{role}</span>}
            {role && adminNote && (
              <>
                <Tooltip
                  content={adminNote}
                  // Below, so it never covers the name it explains.
                  placement="bottom"
                  contentClassName="max-w-64"
                >
                  <Info
                    aria-hidden
                    size={12}
                    className="ml-1 shrink-0"
                    data-testid="admin-access-note"
                  />
                </Tooltip>
                <span className="sr-only"> ({adminNote})</span>
              </>
            )}
            {role && spaces && (
              <span className="shrink-0 whitespace-pre">{' · '}</span>
            )}
            {spaces && <span className="truncate">{spaces}</span>}
          </span>
        )}
      </span>
      {workspace.active &&
        (comfortable ? (
          <span className="text-info-fg shrink-0 text-xs font-semibold">
            {t('workspace.current')}
          </span>
        ) : (
          <Check
            size={16}
            className="text-info-fg shrink-0"
            role="img"
            aria-label={t('workspace.currentWorkspace')}
          />
        ))}
    </>
  );
}

/**
 * A row that can turn into a name field. The row's own control (`children`)
 * is shown until the pencil is pressed; the pencil is offered only when the
 * server says the caller may manage this Workspace. The list keeps which row
 * is being renamed, so only one is at a time.
 */
function RenamableWorkspaceRow({
  workspace,
  disabled,
  density,
  editing,
  onEditingChange,
  children,
}: {
  workspace: WorkspaceDescriptor;
  disabled: boolean;
  density: Density;
  editing: boolean;
  onEditingChange: (editing: boolean) => void;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const renameWorkspace = useWorkspaceStore((s) => s.renameWorkspace);
  const [draft, setDraftState] = useState<string | null>(null);
  const setDraft = (next: string | null) => {
    setDraftState(next);
    if ((next !== null) !== editing) onEditingChange(next !== null);
  };
  // Another row starting a rename ends this one.
  useEffect(() => {
    if (!editing) setDraftState(null);
  }, [editing]);
  const [saving, setSaving] = useState(false);
  const renameButton = useRef<HTMLButtonElement>(null);
  // Closing the editor removes the focused field, so keyboard focus returns
  // to this row's Rename button instead of falling to the page body.
  const refocus = useRef(false);
  useEffect(() => {
    if (draft !== null || !refocus.current) return;
    refocus.current = false;
    renameButton.current?.focus();
  }, [draft]);
  const close = () => {
    refocus.current = true;
    setDraft(null);
  };

  const save = async () => {
    const trimmed = draft?.trim();
    if (!trimmed) return;
    if (trimmed === workspace.name) {
      close();
      return;
    }
    setSaving(true);
    try {
      await renameWorkspace(workspace.workspaceId, trimmed);
      close();
    } catch (error) {
      console.error('[workspace-list] Could not rename Workspace:', error);
      toast(
        error instanceof Error && error.message
          ? error.message
          : t('workspace.renameFailed'),
        { tone: 'danger' },
      );
    } finally {
      setSaving(false);
    }
  };

  if (draft !== null) {
    return (
      <div className="flex items-center gap-1">
        <TextInput
          autoFocus
          aria-label={t('workspace.renameLabel', { workspace: workspace.name })}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            // Enter and Escape confirm or cancel an IME composition first.
            if (
              event.nativeEvent.isComposing ||
              event.nativeEvent.keyCode === 229
            )
              return;
            if (event.key === 'Enter') {
              event.preventDefault();
              void save();
            }
            if (event.key === 'Escape') {
              // Closing the editor can re-enable the host's Escape listener
              // before this same event bubbles to it.
              event.stopPropagation();
              close();
            }
          }}
          disabled={saving}
          className="min-w-0 flex-1"
        />
        <Button
          size="sm"
          onClick={() => void save()}
          disabled={saving || !draft.trim()}
        >
          {t('workspace.renameSave')}
        </Button>
        <Button
          variant="ghost"
          iconOnly
          size="sm"
          onClick={close}
          disabled={saving}
          title={t('workspace.renameCancel')}
          aria-label={t('workspace.renameCancel')}
        >
          <X size={14} />
        </Button>
      </div>
    );
  }

  return (
    <div className="group/workspace-row flex items-center gap-1">
      {children}
      {workspace.canManage && (
        <Button
          ref={renameButton}
          variant="ghost"
          iconOnly
          size="sm"
          // A finger-sized target where rows are (dialog, phone sheet).
          className={cn(
            density === 'comfortable' ? 'size-10' : 'size-8',
            'opacity-0 transition-opacity group-focus-within/workspace-row:opacity-100 group-hover/workspace-row:opacity-100 [@media(hover:none)]:opacity-100',
          )}
          onClick={() => setDraft(workspace.name)}
          disabled={disabled}
          title={t('workspace.rename')}
          aria-label={t('workspace.renameLabel', { workspace: workspace.name })}
        >
          <Pencil size={14} />
        </Button>
      )}
    </div>
  );
}

interface WorkspaceListProps {
  workspaces: WorkspaceDescriptor[];
  /** Called with the chosen row's Workspace; what happens next is the host's. */
  onChoose: (workspace: WorkspaceDescriptor) => void;
  /** While a switch or sync is in flight, no row can be chosen or renamed. */
  disabled?: boolean;
  /** `compact` for the first-run guide; `comfortable` for Settings. */
  density?: Density;
  /** Names the list, e.g. its section heading. */
  'aria-labelledby'?: string;
}

/**
 * The shared list. Rows keep the server's order, which is most recently used
 * first.
 */
export function WorkspaceList({
  workspaces,
  onChoose,
  disabled = false,
  density = 'compact',
  'aria-labelledby': labelledBy,
}: WorkspaceListProps) {
  const [renamingId, setRenamingId] = useState<string | null>(null);
  return (
    <div
      role="list"
      aria-labelledby={labelledBy}
      className="flex flex-col gap-0.5"
    >
      {workspaces.map((workspace) => (
        <div key={workspace.workspaceId} role="listitem">
          <RenamableWorkspaceRow
            workspace={workspace}
            disabled={disabled}
            density={density}
            editing={renamingId === workspace.workspaceId}
            onEditingChange={(editing) =>
              setRenamingId((current) =>
                editing
                  ? workspace.workspaceId
                  : current === workspace.workspaceId
                    ? null
                    : current,
              )
            }
          >
            <button
              type="button"
              aria-current={workspace.active ? 'true' : undefined}
              disabled={disabled}
              onClick={() => onChoose(workspace)}
              className={cn(
                'focus-visible:ring-info enabled:hover:bg-hover flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-lg px-2.5 text-left transition-colors focus-visible:ring-2 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50',
                density === 'comfortable' ? 'min-h-14 py-2' : 'min-h-11 py-1.5',
                workspace.active && 'bg-hover',
              )}
            >
              <WorkspaceRowFace workspace={workspace} density={density} />
            </button>
          </RenamableWorkspaceRow>
        </div>
      ))}
    </div>
  );
}
