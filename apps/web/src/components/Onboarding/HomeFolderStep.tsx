// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { ArrowRight, CircleAlert, RotateCw } from 'lucide-react';
import { useCallback, useId, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { OnboardingLayout } from './OnboardingLayout';
import { getElectronBridge } from '../../hooks/useElectron';
import { useWorkspaceStore } from '../../store/workspaceStore';
import { Button } from '../Common/Button';
import { cn } from '../Common/cn';
import { FolderPickerButton } from '../Common/FolderPickerButton';
import { Input } from '../Common/Input';
import { Spinner } from '../Common/Spinner';
import { useWorkspaceSwitch } from '../Workspace/useWorkspaceSwitch';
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

interface HomeFolderStepProps {
  /** The guide's step strip and corner control, when it has them. */
  stepper?: ReactNode;
  corner?: ReactNode;
  /** Called once a Workspace is open and the person chose to go on. */
  onDone: () => void;
}

/**
 * The guide's first step: where the person's Spaces are kept.
 *
 * - Where a Workspace is a folder, the Server's suggested folder is filled
 *   in. It can be typed over, or chosen with the system folder picker where
 *   the Server's folders can be browsed from here. Opening a folder that does
 *   not exist creates it.
 * - Where each person has named Workspaces of their own, the field holds the
 *   new Workspace's name, above any Workspaces they can already open.
 *
 * The step is also reached with a Workspace already open: back from the next
 * step, or when the guide is opened again from Help. It then shows the
 * current one; going on without changing it changes nothing, and choosing
 * another is a switch like any other (saved first, one at a time).
 *
 * A failure is said once, under the field, and the step stays as it was.
 */
export function HomeFolderStep({
  stepper,
  corner,
  onDone,
}: HomeFolderStepProps) {
  const { t } = useTranslation();
  const noteId = useId();
  const listId = useId();
  const named = useWorkspaceStore(
    (s) => s.capabilities?.namedWorkspaces === true,
  );
  const ready = useWorkspaceStore((s) => s.isReady);
  // An open Workspace the Server does not let the caller change (managed
  // mode, say) is shown as it is; there is nothing to choose.
  const fixed = useWorkspaceStore(
    (s) => s.isReady && s.capabilities?.canChangeWorkspace !== true,
  );
  const currentPath = useWorkspaceStore((s) => s.workspacePath);
  const syncing = useWorkspaceStore((s) => s.isSyncing);
  const storeError = useWorkspaceStore((s) => s.error);
  const workspaces = useWorkspaceStore((s) => s.recentWorkspaces);
  const selectWorkspace = useWorkspaceStore((s) => s.selectWorkspace);
  const createWorkspace = useWorkspaceStore((s) => s.createWorkspace);
  const activateWorkspace = useWorkspaceStore((s) => s.activateRecentWorkspace);
  const [value, setValue] = useState(() => {
    const state = useWorkspaceStore.getState();
    // A Workspace without a folder the caller may see is named instead.
    if (state.isReady) return state.workspacePath ?? state.workspaceName ?? '';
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
  // Why a switch away from the open Workspace did not happen.
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [serverHost] = useState(remoteServerHost);
  const switcher = useWorkspaceSwitch(setSwitchError);
  const busy = syncing || switcher.busy;
  // With a Workspace open there is a name to keep, not one to give.
  const naming = named && !ready;

  /**
   * Open a Workspace, then go on. With none open yet the Store opens it;
   * with one open it is a switch, which saves what is open first.
   */
  const run = useCallback(
    (
      open: () => Promise<void>,
      change: () => Promise<boolean>,
      tried: string | null,
    ) => {
      setPickerError(null);
      setSwitchError(null);
      setFailed(null);
      const attempt = useWorkspaceStore.getState().isReady
        ? change()
        : open().then(
            () => true,
            (failure: unknown) => {
              // The Store keeps the reason; it is shown below, not in a toast.
              console.error('[onboarding] Could not open Workspace:', failure);
              return false;
            },
          );
      void attempt.then((opened) => {
        if (opened) onDone();
        else setFailed(tried);
      });
    },
    [onDone],
  );
  const trimmed = value.trim();
  const submit = () => {
    if (busy) return;
    // Nothing chosen that differs from what is open: just go on.
    if (fixed || (ready && (named || trimmed === currentPath))) return onDone();
    if (!trimmed) return;
    if (named)
      run(
        () => createWorkspace(trimmed),
        () => switcher.create(trimmed),
        value,
      );
    else
      run(
        () => selectWorkspace(trimmed),
        () => switcher.openPath(trimmed),
        value,
      );
  };

  const message = pickerError ?? switchError ?? storeError;
  const retrying = failed !== null && failed === value;

  return (
    <OnboardingLayout
      stepper={stepper}
      corner={corner}
      title={t(
        naming
          ? 'onboarding.nameTitle'
          : named
            ? 'workspace.yourWorkspaces'
            : 'onboarding.homeFolderTitle',
      )}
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
          disabled={busy || (!trimmed && !fixed && !(ready && named))}
          onClick={submit}
        >
          {busy ? (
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
      {(naming || !named) && (
        <GuideField
          value={value}
          onChange={(next) => {
            setValue(next);
            setPickerError(null);
          }}
          onSubmit={submit}
          label={t(named ? 'onboarding.nameLabel' : 'workspace.folder')}
          mono={!named}
          invalid={retrying && !!message}
          disabled={busy || fixed}
          describedBy={message || (!named && serverHost) ? noteId : undefined}
        >
          {!named && !fixed && (
            <FolderPickerButton
              size="md"
              label={t('onboarding.change')}
              disabled={busy}
              onPicked={(path) => {
                setValue(path);
                setPickerError(null);
              }}
              onError={setPickerError}
            />
          )}
        </GuideField>
      )}
      {named && workspaces.length > 0 && (
        <div className={naming ? 'mt-6' : undefined}>
          <div
            id={listId}
            className={naming ? 'text-fg-muted mb-2 px-2.5 text-sm' : 'sr-only'}
          >
            {t(
              naming ? 'onboarding.orOpenExisting' : 'workspace.yourWorkspaces',
            )}
          </div>
          <WorkspaceList
            workspaces={workspaces}
            aria-labelledby={listId}
            disabled={busy || fixed}
            onChoose={(workspace) => {
              if (workspace.active) return;
              run(
                () => activateWorkspace(workspace.workspaceId),
                () => switcher.switchTo(workspace.workspaceId),
                null,
              );
            }}
          />
        </div>
      )}
    </OnboardingLayout>
  );
}
