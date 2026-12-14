// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { CircleAlert, RotateCw, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { AgentStep } from './AgentStep';
import { HomeFolderStep } from './HomeFolderStep';
import { LanguageMenu } from './LanguageMenu';
import { OnboardingDialog, OnboardingLayout } from './OnboardingLayout';
import { OnboardingStepper } from './OnboardingStepper';
import { getElectronBridge } from '../../hooks/useElectron';
import {
  ONBOARDING_STEPS,
  useOnboardingStore,
} from '../../store/onboardingStore';
import { useWorkspaceStore } from '../../store/workspaceStore';
import { Button } from '../Common/Button';
import { Spinner } from '../Common/Spinner';

/**
 * The first-run guide, a dialog over the app: on a new install, when Help
 * opens it again, and (its first step alone) whenever no Workspace is open.
 *
 * It has two steps: the Home folder, which cannot be skipped because nothing
 * works without a Workspace, and the Agents, which can be left for later.
 * The strip in its top left corner names both; a finished step is the way
 * back to it. Escape leaves the second step for later and closes a reopened
 * guide; it does nothing on a first step that has to be taken. A
 * Server that fixes the Workspace itself (managed mode), or one that could
 * not be reached, leaves nothing to choose: the guide then says what went
 * wrong and offers to try again.
 */
export function Onboarding() {
  const { t } = useTranslation();
  const canChoose = useWorkspaceStore((s) => s.mode === 'free');
  const ready = useWorkspaceStore((s) => s.isReady);
  const guiding = useOnboardingStore((s) => s.phase === 'guide');
  const reopened = useOnboardingStore((s) => s.reopened);
  const stored = useOnboardingStore((s) => s.step);
  const goTo = useOnboardingStore((s) => s.goTo);
  const finish = useOnboardingStore((s) => s.finish);
  const close = useOnboardingStore((s) => s.close);

  if (!canChoose && !ready)
    return (
      <OnboardingDialog>
        <WorkspaceUnavailable />
      </OnboardingDialog>
    );

  // Without a Workspace there is only the first step, whatever was reached.
  const step = ready ? stored : 'homeFolder';
  const stepper = guiding ? (
    <OnboardingStepper
      steps={[t('workspace.folder'), t('onboarding.agentStep')]}
      current={ONBOARDING_STEPS.indexOf(step)}
      onSelect={(index) => goTo(ONBOARDING_STEPS[index])}
    />
  ) : undefined;
  const corner = reopened ? (
    <Button
      variant="ghost"
      size="sm"
      iconOnly
      className="text-fg-subtle h-7 w-7"
      title={t('actions.close')}
      aria-label={t('actions.close')}
      onClick={close}
    >
      <X />
    </Button>
  ) : step === 'homeFolder' && !getElectronBridge()?.tabs ? (
    // The desktop app asks for the language on the agreement, before this.
    <LanguageMenu />
  ) : undefined;

  return (
    <OnboardingDialog
      onEscape={
        reopened
          ? close
          : step === 'agent'
            ? () => finish('skipped')
            : undefined
      }
    >
      {step === 'homeFolder' ? (
        <HomeFolderStep
          stepper={stepper}
          corner={corner}
          // Outside the guide the step is all there is; the app takes over.
          onDone={() => guiding && goTo('agent')}
        />
      ) : (
        <AgentStep stepper={stepper} corner={corner} onFinish={finish} />
      )}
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
