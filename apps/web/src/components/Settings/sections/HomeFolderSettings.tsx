// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { X } from 'lucide-react';
import { useCallback, useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ConversationMaintenance } from './ConversationMaintenance';
import { useAgentletFolderPicker } from '../../../hooks/useAgentletFolderPicker';
import { getElectronBridge } from '../../../hooks/useElectron';
import { useSettingsUiStore } from '../../../store/settingsUiStore';
import {
  useWorkspaceLabel,
  useWorkspaceStore,
} from '../../../store/workspaceStore';
import { Button } from '../../Common/Button';
import { FolderPickerButton } from '../../Common/FolderPickerButton';
import { Modal } from '../../Common/Modal';
import { TextInput } from '../../Common/TextInput';
import { Toggle } from '../../Common/Toggle';
import { remoteServerHost } from '../../Onboarding/remoteServer';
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
 * - Where a Workspace is a folder: the current folder, with Change beside it
 *   where the system folder picker can browse the Server's folders, and the
 *   folders used before. Where it cannot (a remote Server, or a picker that
 *   fails to open), a field takes the path of any other folder instead.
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
        <FolderWorkspaces
          switcher={switcher}
          ask={ask}
          showFailure={setFailure}
        />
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
function FolderWorkspaces({
  switcher,
  ask,
  showFailure,
}: ChooserProps & { showFailure: (message: string) => void }) {
  const { t } = useTranslation();
  const label = useWorkspaceLabel();
  const path = useWorkspaceStore((s) => s.workspacePath);
  const spaceCount = useWorkspaceStore((s) => s.canvasCount);
  const syncing = useWorkspaceStore((s) => s.isSyncing);
  const recent = useWorkspaceStore((s) => s.recentWorkspaces);
  const removeRecent = useWorkspaceStore((s) => s.removeRecentWorkspace);
  // Whether the system folder picker can browse where the Server keeps its
  // folders: it is the one way to another folder then, and typing a path is
  // otherwise. A Server on another machine may have a picker of its own, but
  // not one this person can see.
  const [serverHost] = useState(remoteServerHost);
  const canPick = useAgentletFolderPicker() && serverHost === null;
  const maintenance = useWorkspaceStore(
    (s) => s.mode === 'free' && s.capabilities?.nativePicker,
  );
  // A picker that turned out not to work here leaves typing as the way.
  const [pickerFailed, setPickerFailed] = useState(false);
  const disabled = syncing || switcher.busy;
  const others = recent.filter((workspace) => !workspace.active);
  const open = (folder: string) => ask(folder, () => switcher.openPath(folder));

  return (
    <>
      {label && (
        <SettingSection title={t('workspace.current')}>
          <SettingRow title={label} description={path ?? undefined}>
            <div className="flex items-center gap-3">
              {spaceCount !== null && (
                <span className="text-fg-muted text-xs">
                  {t('canvasList.canvasCount', { count: spaceCount })}
                </span>
              )}
              <FolderPickerButton
                size="field"
                label={t('onboarding.change')}
                enabled={canPick && !pickerFailed}
                disabled={disabled}
                onPicked={open}
                onError={(message) => {
                  setPickerFailed(true);
                  showFailure(message);
                }}
              />
            </div>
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
      {/* Without a current folder to change there is no row to hold Change. */}
      {maintenance && path && serverHost === null && (
        <ConversationMaintenance key={path} />
      )}
      {(!canPick || pickerFailed || !label) && (
        <SubmitField
          title={t('workspace.openOther')}
          placeholder={t('workspace.pathPlaceholder')}
          action={t('workspace.openFolderButton')}
          path
          disabled={disabled}
          onSubmit={open}
        />
      )}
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
 * A section that is one text field and the button that acts on it: a
 * Workspace's name to create, or a folder's path to open. The two sit
 * straight under the heading, without a card around them. What was typed
 * stays until the page closes, so a failed attempt can be tried again.
 */
function SubmitField({
  title,
  placeholder,
  action,
  hint,
  path = false,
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
  disabled: boolean;
  onSubmit: (value: string) => void;
}) {
  const [value, setValue] = useState('');
  const submit = () => {
    const trimmed = value.trim();
    if (trimmed) onSubmit(trimmed);
  };
  return (
    <SettingSection title={title} bare>
      <div className="flex gap-2">
        <TextInput
          type="text"
          size="field"
          mono={path}
          value={value}
          onChange={(event) => setValue(event.target.value)}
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
          aria-label={title}
          placeholder={placeholder}
          disabled={disabled}
          className="text-fg-default focus:border-edge-strong min-w-0 flex-1 focus:ring-0"
        />
        <Button
          variant="outline"
          size="field"
          disabled={disabled || !value.trim()}
          onClick={submit}
        >
          {action}
        </Button>
      </div>
      {hint && <p className="text-fg-muted mt-2 px-0.5 text-xs">{hint}</p>}
    </SettingSection>
  );
}
