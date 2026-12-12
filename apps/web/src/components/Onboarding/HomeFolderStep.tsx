// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { ArrowRight, CircleAlert, RotateCw } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { OnboardingLayout } from './OnboardingLayout';
import { getElectronBridge } from '../../hooks/useElectron';
import { useWorkspaceStore } from '../../store/workspaceStore';
import { Button } from '../Common/Button';
import { cn } from '../Common/cn';
import { FolderPickerButton } from '../Common/FolderPickerButton';
import { Input } from '../Common/Input';
import { Spinner } from '../Common/Spinner';
import { WorkspaceList } from '../Workspace/WorkspaceList';

/**
 * The host of a Server on another machine, whose folders the person cannot
 * browse from here; `null` when the Server runs on this one.
 */
function remoteServerHost(): string | null {
  const { hostname, host } = window.location;
  const local =
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '[::1]';
  return getElectronBridge()?.isRemoteServer || !local ? host : null;
}

/**
 * The guide's one large field: what is typed sits in a bordered row, with
 * room at its end for the action that fills it in another way.
 */
function GuideField({
  value,
  onChange,
  onSubmit,
  label,
  mono,
  invalid,
  disabled,
  describedBy,
  children,
}: {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  /** The field's accessible name; the step's heading asks the question. */
  label: string;
  mono?: boolean;
  invalid: boolean;
  disabled: boolean;
  describedBy?: string;
  children?: ReactNode;
}) {
  return (
    <div
      className={cn(
        'bg-surface shadow-bottom flex h-14 items-center gap-3 rounded-xl border pr-2 pl-4',
        invalid
          ? 'border-danger'
          : 'border-edge-default focus-within:border-info focus-within:ring-info-bg focus-within:ring-2',
      )}
    >
      <Input
        // The guide asks one question; its answer is where typing starts.

        autoFocus
        aria-label={label}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          // Enter confirms an IME composition before it submits.
          if (
            event.nativeEvent.isComposing ||
            event.nativeEvent.keyCode === 229
          )
            return;
          if (event.key === 'Enter') {
            event.preventDefault();
            onSubmit();
          }
        }}
        disabled={disabled}
        spellCheck={false}
        autoComplete="off"
        className={cn(
          'text-fg-default h-full min-w-0 flex-1 bg-transparent text-base outline-none disabled:opacity-50',
          mono && 'font-mono',
        )}
      />
      {children}
    </div>
  );
}

/**
 * The first-run guide's first step: where the person's Spaces are kept.
 *
 * - Where a Workspace is a folder, the Server's suggested folder is filled
 *   in. It can be typed over, or chosen with the system folder picker where
 *   the Server's folders can be browsed from here. Opening a folder that does
 *   not exist creates it.
 * - Where each person has named Workspaces of their own, the field holds the
 *   new Workspace's name, above any Workspaces they can already open.
 *
 * A failure is said once, under the field, and the step stays as it was.
 * The guard above removes the step as soon as a Workspace is open.
 */
export function HomeFolderStep() {
  const { t } = useTranslation();
  const noteId = useId();
  const listId = useId();
  const named = useWorkspaceStore(
    (s) => s.capabilities?.namedWorkspaces === true,
  );
  const syncing = useWorkspaceStore((s) => s.isSyncing);
  const error = useWorkspaceStore((s) => s.error);
  const workspaces = useWorkspaceStore((s) => s.recentWorkspaces);
  const selectWorkspace = useWorkspaceStore((s) => s.selectWorkspace);
  const createWorkspace = useWorkspaceStore((s) => s.createWorkspace);
  const activateWorkspace = useWorkspaceStore((s) => s.activateRecentWorkspace);
  const [value, setValue] = useState(() => {
    const state = useWorkspaceStore.getState();
    if (state.capabilities?.namedWorkspaces)
      return t('onboarding.defaultWorkspaceName');
    // The folder used last time could not be opened: keep it in the field,
    // next to the reason, rather than offering a different one.
    return (
      (state.error ? state.recentWorkspaces[0]?.path : null) ??
      state.suggestedPath ??
      ''
    );
  });
  // What was last tried and failed; editing the field makes it a new try.
  const [failed, setFailed] = useState<string | null>(() =>
    useWorkspaceStore.getState().error ? value : null,
  );
  // Whatever the picker itself could not do, such as a Server without one.
  const [pickerError, setPickerError] = useState<string | null>(null);
  const [serverHost] = useState(remoteServerHost);

  const run = (action: () => Promise<void>, tried: string | null) => {
    setPickerError(null);
    setFailed(null);
    // The store keeps the reason; it is shown below, not in a toast.
    action().catch((failure: unknown) => {
      console.error('[onboarding] Could not open Workspace:', failure);
      setFailed(tried);
    });
  };
  const trimmed = value.trim();
  const submit = () => {
    if (!trimmed || syncing) return;
    run(
      () => (named ? createWorkspace(trimmed) : selectWorkspace(trimmed)),
      value,
    );
  };

  const message = pickerError ?? error;
  const retrying = failed !== null && failed === value;

  return (
    <OnboardingLayout
      title={t(named ? 'onboarding.nameTitle' : 'onboarding.homeFolderTitle')}
      note={
        message ? (
          <p
            id={noteId}
            role="alert"
            className="text-danger-fg flex items-center gap-2 text-sm"
          >
            <CircleAlert aria-hidden size={16} className="shrink-0" />
            {message}
          </p>
        ) : !named && serverHost ? (
          <p id={noteId} className="text-fg-muted text-sm">
            {t('onboarding.serverPathNote', { host: serverHost })}
          </p>
        ) : null
      }
      actions={
        <Button
          size="lg"
          className="min-w-40"
          disabled={!trimmed || syncing}
          onClick={submit}
        >
          {syncing ? (
            <>
              <Spinner size="sm" />
              {t('onboarding.opening')}
            </>
          ) : retrying ? (
            <>
              <RotateCw aria-hidden />
              {t('onboarding.retry')}
            </>
          ) : (
            <>
              {t('onboarding.continue')}
              <ArrowRight aria-hidden />
            </>
          )}
        </Button>
      }
    >
      <GuideField
        value={value}
        onChange={(next) => {
          setValue(next);
          setPickerError(null);
        }}
        onSubmit={submit}
        label={t(named ? 'onboarding.nameLabel' : 'workspace.folder')}
        mono={!named}
        invalid={retrying && !!error}
        disabled={syncing}
        describedBy={message || (!named && serverHost) ? noteId : undefined}
      >
        {!named && (
          <FolderPickerButton
            size="md"
            label={t('onboarding.change')}
            disabled={syncing}
            onPicked={(path) => {
              setValue(path);
              setPickerError(null);
            }}
            onError={setPickerError}
          />
        )}
      </GuideField>
      {named && workspaces.length > 0 && (
        <div className="mt-6">
          <div id={listId} className="text-fg-muted mb-2 px-2.5 text-sm">
            {t('onboarding.orOpenExisting')}
          </div>
          <WorkspaceList
            workspaces={workspaces}
            aria-labelledby={listId}
            disabled={syncing}
            onChoose={(workspace) =>
              run(() => activateWorkspace(workspace.workspaceId), null)
            }
          />
        </div>
      )}
    </OnboardingLayout>
  );
}
