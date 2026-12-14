// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { CircleAlert, RotateCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { HomeFolderStep } from './HomeFolderStep';
import { OnboardingDialog, OnboardingLayout } from './OnboardingLayout';
import { useWorkspaceStore } from '../../store/workspaceStore';
import { Button } from '../Common/Button';
import { Spinner } from '../Common/Spinner';

/**
 * The first-run guide: a dialog over the app while no Workspace is open.
 *
 * Its one step chooses the Home folder. A Server that fixes the Workspace
 * itself (managed mode), or one that could not be reached, leaves nothing to
 * choose: the guide then says what went wrong and offers to try again.
 */
export function Onboarding() {
  const canChoose = useWorkspaceStore((s) => s.mode === 'free');
  return (
    <OnboardingDialog>
      {canChoose ? <HomeFolderStep /> : <WorkspaceUnavailable />}
    </OnboardingDialog>
  );
}

function WorkspaceUnavailable() {
  const { t } = useTranslation();
  const error = useWorkspaceStore((s) => s.error);
  const syncing = useWorkspaceStore((s) => s.isSyncing);
  const init = useWorkspaceStore((s) => s.init);
  return (
    <OnboardingLayout
      title={t('onboarding.unavailableTitle')}
      actions={
        <Button
          size="md"
          className="min-w-24"
          disabled={syncing}
          onClick={() => void init()}
        >
          {syncing ? <Spinner size="sm" /> : <RotateCw aria-hidden />}
          {t('onboarding.retry')}
        </Button>
      }
    >
      {error && (
        <p
          role="alert"
          className="text-danger-fg flex items-center gap-1.5 text-[13px]"
        >
          <CircleAlert aria-hidden size={14} className="shrink-0" />
          {error}
        </p>
      )}
    </OnboardingLayout>
  );
}
