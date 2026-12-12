// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { CircleAlert, RotateCw, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { AgentStep } from './AgentStep';
import { HomeFolderStep } from './HomeFolderStep';
import { LanguageMenu } from './LanguageMenu';
import { OnboardingLayout } from './OnboardingLayout';
import { OnboardingStepper } from './OnboardingStepper';
import {
  ONBOARDING_STEPS,
  useOnboardingStore,
} from '../../store/onboardingStore';
import { useWorkspaceStore } from '../../store/workspaceStore';
import { Button } from '../Common/Button';
import { Spinner } from '../Common/Spinner';

/**
 * The first-run guide, shown in place of the app: on a new install, when
 * Help opens it again, and (its first step alone) whenever no Workspace is
 * open.
 *
 * It has two steps: the Home folder, which cannot be skipped because nothing
 * works without a Workspace, and the Agents, which can be left for later.
 * The strip at the top names both; a finished step is the way back to it. A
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

  if (!canChoose && !ready) return <WorkspaceUnavailable />;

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
      size="md"
      iconOnly
      title={t('actions.close')}
      aria-label={t('actions.close')}
      onClick={close}
    >
      <X />
    </Button>
  ) : step === 'homeFolder' ? (
    <LanguageMenu />
  ) : undefined;

  return step === 'homeFolder' ? (
    <HomeFolderStep
      stepper={stepper}
      corner={corner}
      // Outside the guide the step is all there is; the app takes over.
      onDone={() => guiding && goTo('agent')}
    />
  ) : (
    <AgentStep stepper={stepper} corner={corner} onFinish={finish} />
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
          size="lg"
          className="min-w-40"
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
          className="text-danger-fg flex items-center justify-center gap-2 text-sm"
        >
          <CircleAlert aria-hidden size={16} className="shrink-0" />
          {error}
        </p>
      )}
    </OnboardingLayout>
  );
}
