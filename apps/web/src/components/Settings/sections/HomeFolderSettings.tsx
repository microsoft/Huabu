// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { X } from 'lucide-react';
import { useCallback, useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { getElectronBridge } from '../../../hooks/useElectron';
import { useSettingsUiStore } from '../../../store/settingsUiStore';
import {
  useWorkspaceLabel,
  useWorkspaceStore,
} from '../../../store/workspaceStore';
import { Button } from '../../Common/Button';
import { Modal } from '../../Common/Modal';
import { PathInput } from '../../Common/PathInput';
import { Toggle } from '../../Common/Toggle';
import { useWorkspaceSwitch } from '../../Workspace/useWorkspaceSwitch';
import { isOwnWorkspace, WorkspaceList } from '../../Workspace/WorkspaceList';
import { SettingRow } from '../Common/SettingRow';
import { SettingSection } from '../Common/SettingSection';

/** A switch the person asked for and has not confirmed yet. */
interface PendingSwitch {
  /** What the confirmation names: a Workspace's name, or a folder's path. */
  target: string;
  run: () => Promise<boolean>;
}

/**
 * Settings' Home folder page: where the person sees which Workspace they are
 * in and changes it. It is the one place the Workspace is changed from inside
 * the app.
 *
 * - Where a Workspace is a folder: the current folder, the folders used
 *   before, and a field to open any other folder.
 * - Where each person has named Workspaces of their own: their Workspaces
 *   (with rename), and a field to create one. An administrator can also show
 *   other people's Workspaces.
 *
 * Every change is confirmed once, since it saves the open Space and leaves
 * it. A change that lands closes Settings; one that fails says why here and
 * leaves the person where they were.
 */
export function HomeFolderSettings() {
  const { t } = useTranslation();
  const named = useWorkspaceStore(
    (s) => s.capabilities?.namedWorkspaces === true,
  );
  const refreshWorkspaces = useWorkspaceStore((s) => s.refreshWorkspaces);
  const closeSettings = useSettingsUiStore((s) => s.close);
  const [failure, setFailure] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingSwitch | null>(null);
  const switcher = useWorkspaceSwitch(setFailure);

  // Names, roles and Space counts may have changed since the last switch.
  useEffect(() => {
    void refreshWorkspaces();
  }, [refreshWorkspaces]);

  const ask = useCallback((target: string, run: () => Promise<boolean>) => {
    setFailure(null);
    setPending({ target, run });
  }, []);
  const confirm = () => {
    if (!pending) return;
    setPending(null);
    void pending.run().then((switched) => {
      if (switched) closeSettings();
    });
  };

  return (
    <>
      {named ? (
        <NamedWorkspaces switcher={switcher} ask={ask} />
      ) : (
        <FolderWorkspaces switcher={switcher} ask={ask} />
      )}
      {failure && (
        <p role="alert" className="text-danger-fg px-0.5 text-xs">
          {failure}
        </p>
      )}
      <Modal
        isOpen={pending !== null}
        title={t('workspace.switchConfirmTitle', {
          workspace: pending?.target ?? '',
        })}
        description={t(
          getElectronBridge()?.tabs
            ? 'workspace.switchConfirmTabs'
            : 'workspace.switchConfirm',
        )}
        onClose={() => setPending(null)}
        className="w-100 max-w-[calc(100vw-2rem)]"
        footer={
          <>
            <Button variant="ghost" onClick={() => setPending(null)}>
              {t('actions.cancel')}
            </Button>
            <Button onClick={confirm}>{t('workspace.saveAndSwitch')}</Button>
          </>
        }
      />
    </>
  );
}

interface ChooserProps {
  switcher: ReturnType<typeof useWorkspaceSwitch>;
  ask: (target: string, run: () => Promise<boolean>) => void;
}

/** Folder Workspaces: the current folder, earlier ones, and any other. */
function FolderWorkspaces({ switcher, ask }: ChooserProps) {
  const { t } = useTranslation();
  const label = useWorkspaceLabel();
  const path = useWorkspaceStore((s) => s.workspacePath);
  const spaceCount = useWorkspaceStore((s) => s.canvasCount);
  const syncing = useWorkspaceStore((s) => s.isSyncing);
  const recent = useWorkspaceStore((s) => s.recentWorkspaces);
  const removeRecent = useWorkspaceStore((s) => s.removeRecentWorkspace);
  const disabled = syncing || switcher.busy;
  const others = recent.filter((workspace) => !workspace.active);

  return (
    <>
      {label && (
        <SettingSection title={t('workspace.current')}>
          <SettingRow title={label} description={path ?? undefined}>
            {spaceCount !== null && (
              <span className="text-fg-muted text-xs">
                {t('canvasList.canvasCount', { count: spaceCount })}
              </span>
            )}
          </SettingRow>
        </SettingSection>
      )}
      {others.length > 0 && (
        <SettingSection title={t('workspace.recent')}>
          {others.map((workspace) => (
            <SettingRow
              key={workspace.workspaceId}
              title={workspace.name}
              description={workspace.path ?? undefined}
            >
              <div className="flex items-center gap-1">
                <Button
                  variant="outline"
                  size="field"
                  disabled={disabled}
                  aria-label={t('workspace.switchTo', {
                    workspace: workspace.name,
                  })}
                  onClick={() =>
                    ask(workspace.name, () =>
                      switcher.switchTo(workspace.workspaceId),
                    )
                  }
                >
                  {t('workspace.switch')}
                </Button>
                <Button
                  variant="ghost"
                  size="field"
                  iconOnly
                  disabled={disabled}
                  title={t('workspace.removeRecent')}
                  aria-label={t('workspace.removeRecentNamed', {
                    workspace: workspace.name,
                  })}
                  onClick={() => removeRecent(workspace.workspaceId)}
                >
                  <X />
                </Button>
              </div>
            </SettingRow>
          ))}
        </SettingSection>
      )}
      <SubmitField
        title={t('workspace.openOther')}
        placeholder={t('workspace.pathPlaceholder')}
        action={t('workspace.openFolderButton')}
        path
        picker
        disabled={disabled}
        onSubmit={(folder) => ask(folder, () => switcher.openPath(folder))}
      />
    </>
  );
}

/** Named Workspaces: the person's own, and a field to create one. */
function NamedWorkspaces({ switcher, ask }: ChooserProps) {
  const { t } = useTranslation();
  const listLabel = useId();
  const everyWorkspace = useWorkspaceStore((s) => s.recentWorkspaces);
  const syncing = useWorkspaceStore((s) => s.isSyncing);
  const folders = useWorkspaceStore(
    (s) => s.capabilities?.folderWorkspaces === true,
  );
  const [showOthers, setShowOthers] = useState(false);
  const disabled = syncing || switcher.busy;
  // Only an administrator has other people's Workspaces to show. The
  // person's own come first, so the current one is not buried among them.
  const hasOthers = everyWorkspace.some(
    (workspace) => !isOwnWorkspace(workspace),
  );
  const own = everyWorkspace.filter(isOwnWorkspace);
  const workspaces = showOthers
    ? [...own, ...everyWorkspace.filter((w) => !isOwnWorkspace(w))]
    : own;
  // Roles exist only where each person's access is decided per Workspace.
  const hasRoles = workspaces.some((workspace) => workspace.role !== undefined);

  return (
    <>
      <SettingSection
        title={t('workspace.yourWorkspaces')}
        action={
          hasOthers ? (
            <div className="text-fg-muted flex items-center gap-2 text-xs">
              <span aria-hidden>{t('workspace.showOthers')}</span>
              <Toggle
                label={t('workspace.showOthers')}
                checked={showOthers}
                disabled={disabled}
                onChange={setShowOthers}
              />
            </div>
          ) : undefined
        }
      >
        <span id={listLabel} className="sr-only">
          {t('workspace.yourWorkspaces')}
        </span>
        <div className="p-1.5">
          <WorkspaceList
            workspaces={workspaces}
            density="comfortable"
            aria-labelledby={listLabel}
            disabled={disabled}
            onChoose={(workspace) => {
              if (!workspace.active)
                ask(workspace.name, () =>
                  switcher.switchTo(workspace.workspaceId),
                );
            }}
          />
        </div>
      </SettingSection>
      <SubmitField
        title={t('workspace.newWorkspace')}
        placeholder={t('workspace.namePlaceholder')}
        action={t('workspace.create')}
        hint={hasRoles ? t('workspace.createHint') : undefined}
        disabled={disabled}
        onSubmit={(name) => ask(name, () => switcher.create(name))}
      />
      {folders && (
        <SubmitField
          title={t('workspace.openFolder')}
          placeholder={t('workspace.pathPlaceholder')}
          action={t('workspace.openFolderButton')}
          path
          disabled={disabled}
          onSubmit={(folder) => ask(folder, () => switcher.openFolder(folder))}
        />
      )}
    </>
  );
}

/**
 * A section holding one text field and the button that acts on it: a
 * Workspace's name to create, or a folder's path to open. What was typed
 * stays until the page closes, so a failed attempt can be tried again.
 */
function SubmitField({
  title,
  placeholder,
  action,
  hint,
  path = false,
  picker = false,
  disabled,
  onSubmit,
}: {
  title: string;
  placeholder: string;
  /** The button's words. */
  action: string;
  /** A line under the field, e.g. who will own the new Workspace. */
  hint?: string;
  /** The field holds a folder's path rather than a name. */
  path?: boolean;
  /** Offer the system folder picker, where the Server's folders are local. */
  picker?: boolean;
  disabled: boolean;
  onSubmit: (value: string) => void;
}) {
  const [value, setValue] = useState('');
  const submit = (next = value) => {
    const trimmed = next.trim();
    if (trimmed) onSubmit(trimmed);
  };
  return (
    <SettingSection title={title}>
      <div className="px-3.5 py-3">
        <div className="flex gap-2">
          <PathInput
            size="field"
            mono={path}
            pickerEnabled={picker}
            value={value}
            onChange={setValue}
            onPicked={submit}
            onKeyDown={(event) => {
              // Enter confirms an IME composition before it submits.
              if (
                event.nativeEvent.isComposing ||
                event.nativeEvent.keyCode === 229
              )
                return;
              if (event.key === 'Enter') {
                event.preventDefault();
                submit();
              }
            }}
            ariaLabel={title}
            placeholder={placeholder}
            disabled={disabled}
            className="min-w-0 flex-1 gap-2"
          />
          <Button
            variant="outline"
            size="field"
            disabled={disabled || !value.trim()}
            onClick={() => submit()}
          >
            {action}
          </Button>
        </div>
        {hint && <p className="text-fg-muted mt-2 text-xs">{hint}</p>}
      </div>
    </SettingSection>
  );
}
