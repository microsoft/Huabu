// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { ArrowRight, Check, Copy, RefreshCw } from 'lucide-react';
import { useEffect, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { OnboardingLayout } from './OnboardingLayout';
import { getElectronBridge } from '../../hooks/useElectron';
import { useAcpProfilesStore } from '../../store/acpProfilesStore';
import { useSettingsUiStore } from '../../store/settingsUiStore';
import { getDefaultAgentIcon, readAgentIcon } from '../../utils/agentIcon';
import { AgentIcon, type AgentIconValue } from '../Common/AgentIcon';
import { Button } from '../Common/Button';
import { cn } from '../Common/cn';
import { Spinner } from '../Common/Spinner';
import { toast } from '../Common/Toast';
import { useDetectedClis } from '../Settings/agent-profiles/useDetectedClis';

interface AgentStepProps {
  stepper?: ReactNode;
  corner?: ReactNode;
  /** Called to end the guide: with an Agent ready, or leaving it for later. */
  onFinish: (outcome: 'completed' | 'skipped') => void;
}

/** One line of the Agent list: its avatar, its name, and where it stands. */
function AgentRow({
  icon,
  name,
  ready,
  children,
}: {
  icon: AgentIconValue;
  name: string;
  ready: boolean;
  children: ReactNode;
}) {
  return (
    <li className="flex min-h-14 items-center gap-3 px-4">
      <AgentIcon
        {...icon}
        size={28}
        className={cn('shrink-0', !ready && 'opacity-50 grayscale')}
      />
      <span
        className={cn(
          'min-w-0 flex-1 truncate text-base',
          ready ? 'text-fg-default font-medium' : 'text-fg-muted',
        )}
      >
        {name}
      </span>
      {children}
    </li>
  );
}

/**
 * The guide's second step: the Agents Huabu can already talk to.
 *
 * It is a status list, not a choice. Each Agent found on a connected device
 * is listed as ready, and nothing else is: the ones that are not installed
 * would only be noise beside them. Which Agent a conversation uses is decided
 * as it always is, not here.
 *
 * With no Agent ready the step explains itself in one line, lists the Agents
 * a connected device could run, each with its install command to copy, and
 * offers to look again or to set one up later; the guide never holds anyone
 * here.
 */
export function AgentStep({ stepper, corner, onFinish }: AgentStepProps) {
  const { t } = useTranslation();
  const init = useAcpProfilesStore((s) => s.init);
  const refresh = useAcpProfilesStore((s) => s.refresh);
  const loaded = useAcpProfilesStore((s) => s.loaded);
  const loading = useAcpProfilesStore((s) => s.loading);
  const failed = useAcpProfilesStore((s) => s.error !== null);
  const profiles = useAcpProfilesStore((s) => s.profiles);
  const selectable = useAcpProfilesStore((s) => s.selectableProfileIds);
  const devices = useAcpProfilesStore((s) => s.connectedDevices);
  const localDeviceId = useAcpProfilesStore((s) => s.folderPickerAgentletId);
  const openSettings = useSettingsUiStore((s) => s.open);

  useEffect(() => {
    void init();
  }, [init]);

  // The device whose missing Agents are worth listing: this machine's when
  // it is connected, otherwise the first connected one.
  const deviceId =
    devices.find((device) => device.agentletId === localDeviceId)?.agentletId ??
    devices[0]?.agentletId;
  const catalogue = useDetectedClis(deviceId !== undefined, {
    agentletId: deviceId,
  });

  // An automatic Profile is named "Agent (device)". With the device already
  // implied, the Agent's own name is enough here.
  const agentName = (alias: string) => {
    const device = devices.find((entry) =>
      alias.endsWith(` (${entry.displayName})`),
    );
    return device ? alias.slice(0, -` (${device.displayName})`.length) : alias;
  };
  const ready = profiles.filter(
    (profile) => profile.visible !== false && selectable.includes(profile.id),
  );
  const missing =
    ready.length === 0
      ? catalogue.detectedClis.filter((agent) => agent.status !== 'ready')
      : [];
  // Before the first answer there is nothing to say about any Agent yet.
  const detecting = !loaded && !failed;
  const lookAgain = () => {
    void refresh();
    catalogue.recheck();
  };
  const copyInstall = (command: string) => {
    navigator.clipboard.writeText(command).then(
      () => toast(t('settings.installHintCopied'), { tone: 'success' }),
      (error: unknown) =>
        toast(error instanceof Error ? error.message : String(error), {
          tone: 'danger',
        }),
    );
  };
  // A desktop app on someone else's Server brings its own machine's Agents
  // by connecting this machine, which is done in Settings.
  const canConnectThisDevice =
    getElectronBridge()?.isRemoteServer === true &&
    getElectronBridge()?.localAgent !== undefined;

  return (
    <OnboardingLayout
      stepper={stepper}
      corner={corner}
      title={t('onboarding.agentTitle')}
      description={
        !detecting && ready.length === 0
          ? t('onboarding.noAgentFound')
          : undefined
      }
      actions={
        detecting ? (
          <Button size="lg" className="min-w-40" disabled>
            <Spinner size="sm" />
            {t('onboarding.detecting')}
          </Button>
        ) : ready.length > 0 ? (
          <Button
            size="lg"
            className="min-w-40"
            onClick={() => onFinish('completed')}
          >
            {t('onboarding.start')}
            <ArrowRight aria-hidden />
          </Button>
        ) : (
          <>
            <Button
              variant="outline"
              size="lg"
              className="min-w-40"
              disabled={loading}
              onClick={lookAgain}
            >
              {loading ? <Spinner size="sm" /> : <RefreshCw aria-hidden />}
              {t('onboarding.detectAgain')}
            </Button>
            <Button
              size="lg"
              className="min-w-40"
              onClick={() => onFinish('skipped')}
            >
              {t('onboarding.later')}
            </Button>
          </>
        )
      }
      note={
        !detecting && ready.length === 0 && canConnectThisDevice ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => openSettings('agent')}
          >
            {t('onboarding.connectThisDevice')}
          </Button>
        ) : undefined
      }
    >
      {(ready.length > 0 || missing.length > 0) && (
        <ul
          aria-label={t('onboarding.agentTitle')}
          // A long catalogue scrolls inside the panel; the buttons stay put.
          className="bg-surface border-edge-default shadow-bottom max-h-72 overflow-y-auto rounded-xl border py-1"
        >
          {ready.map((profile) => (
            <AgentRow
              key={profile.id}
              icon={readAgentIcon(profile)}
              name={agentName(profile.alias)}
              ready
            >
              <span className="text-success-fg flex shrink-0 items-center gap-1.5 text-sm">
                <Check aria-hidden size={16} />
                {t('onboarding.agentReady')}
              </span>
            </AgentRow>
          ))}
          {missing.map((agent) => (
            <AgentRow
              key={agent.id}
              icon={getDefaultAgentIcon(agent.id)}
              name={agent.displayName}
              ready={false}
            >
              {agent.installHint ? (
                <Button
                  variant="ghost"
                  tone="info"
                  size="sm"
                  className="shrink-0"
                  title={agent.installHint}
                  onClick={() => copyInstall(agent.installHint)}
                >
                  <Copy aria-hidden />
                  {t('onboarding.copyInstall')}
                </Button>
              ) : (
                <span className="text-fg-subtle shrink-0 text-sm">
                  {t('onboarding.agentNotInstalled')}
                </span>
              )}
            </AgentRow>
          ))}
        </ul>
      )}
    </OnboardingLayout>
  );
}
