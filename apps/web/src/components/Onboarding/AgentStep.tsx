// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { Check, Copy, RefreshCw } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { OnboardingLayout } from './OnboardingLayout';
import { remoteServerHost } from './remoteServer';
import { getElectronBridge } from '../../hooks/useElectron';
import { useAcpProfilesStore } from '../../store/acpProfilesStore';
import { useSettingsUiStore } from '../../store/settingsUiStore';
import { getDefaultAgentIcon, readAgentIcon } from '../../utils/agentIcon';
import { copyToClipboard } from '../../utils/io/clipboard';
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

/**
 * The device that is this computer, among the connected ones.
 *
 * A desktop app on someone else's Server knows it from its own connection to
 * that Server, and has none until this computer is connected. Where the
 * Server runs on this computer, it names its own device. A browser on
 * someone else's Server has no device of its own.
 */
function useThisDeviceId(serverDeviceId: string | null): string | undefined {
  const bridge = getElectronBridge();
  const localAgent = bridge?.isRemoteServer ? bridge.localAgent : undefined;
  const [ownDeviceId, setOwnDeviceId] = useState<string>();
  useEffect(() => {
    if (!localAgent) return;
    let live = true;
    // An event is newer than the answer to a question asked before it.
    let heard = false;
    const apply = (state: { agentletId?: string; status: string }) => {
      if (live)
        setOwnDeviceId(
          state.status === 'connected' ? state.agentletId : undefined,
        );
    };
    const unsubscribe = localAgent.onState((state) => {
      heard = true;
      apply(state);
    });
    void localAgent.getState().then(
      (state) => {
        if (!heard) apply(state);
      },
      () => {},
    );
    return () => {
      live = false;
      unsubscribe();
    };
  }, [localAgent]);
  if (localAgent) return ownDeviceId;
  return remoteServerHost() === null
    ? (serverDeviceId ?? undefined)
    : undefined;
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
    <li className="flex min-h-9 items-center gap-3">
      <AgentIcon
        {...icon}
        size={24}
        className={cn('shrink-0', !ready && 'opacity-50 grayscale')}
      />
      <span
        className={cn(
          'min-w-0 flex-1 truncate text-sm',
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
 * With no Agent ready the step says so in one line above the list of the
 * Agents this computer could run: one that is not installed has its install
 * command to copy, one that is installed but not yet added leads to Settings,
 * where Agents are added. It offers to look again or to set one up later; the
 * guide never holds anyone here.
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
  const serverDeviceId = useAcpProfilesStore((s) => s.folderPickerAgentletId);
  const openSettings = useSettingsUiStore((s) => s.open);
  const thisDeviceId = useThisDeviceId(serverDeviceId);
  const primaryRef = useRef<HTMLButtonElement>(null);

  // The step is a status screen: every visit asks again, so an Agent whose
  // device has left since the last answer is not still shown as ready.
  useEffect(() => {
    if (useAcpProfilesStore.getState().initStarted) void refresh();
    else void init();
  }, [init, refresh]);

  // An automatic Profile is named "Agent (device)". With the device already
  // implied, the Agent's own name is enough here.
  const agentName = (alias: string) => {
    const device = devices.find((entry) =>
      alias.endsWith(` (${entry.displayName})`),
    );
    return device ? alias.slice(0, -` (${device.displayName})`.length) : alias;
  };
  // After a failed look the store keeps what it knew before, which may no
  // longer hold; nothing is called ready on the strength of that.
  const ready = failed
    ? []
    : profiles.filter(
        (profile) =>
          profile.visible !== false && selectable.includes(profile.id),
      );
  // What could be installed is asked only when nothing is ready, and only of
  // this computer: another device's install commands are for another system.
  const deviceId = devices.find(
    (device) => device.agentletId === thisDeviceId,
  )?.agentletId;
  const catalogue = useDetectedClis(
    loaded && ready.length === 0 && deviceId !== undefined,
    { agentletId: deviceId },
  );
  const available = ready.length === 0 ? catalogue.detectedClis : [];
  // Before the first answer there is nothing to say about any Agent yet.
  const detecting = !loaded && !failed;
  const lookAgain = () => {
    void refresh();
    catalogue.recheck();
  };
  // A hint is a command for some Agents and a sentence or a link for others.
  const copyInstall = (hint: string) => {
    copyToClipboard(hint).then(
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
      focusRef={primaryRef}
      stepper={stepper}
      corner={corner}
      title={t('onboarding.agentTitle')}
      actions={
        detecting ? (
          // Looking must not hold anyone: a Server slow to answer about
          // Agents has still opened the Workspace.
          <>
            <Button variant="outline" size="md" className="min-w-24" disabled>
              <Spinner size="sm" />
              {t('onboarding.detecting')}
            </Button>
            <Button
              ref={primaryRef}
              size="md"
              className="min-w-24"
              onClick={() => onFinish('skipped')}
            >
              {t('onboarding.later')}
            </Button>
          </>
        ) : ready.length > 0 ? (
          <Button
            ref={primaryRef}
            size="md"
            className="min-w-24"
            onClick={() => onFinish('completed')}
          >
            {t('onboarding.start')}
          </Button>
        ) : (
          <>
            <Button
              variant="outline"
              size="md"
              className="min-w-24"
              disabled={loading}
              onClick={lookAgain}
            >
              {loading ? <Spinner size="sm" /> : <RefreshCw aria-hidden />}
              {t('onboarding.detectAgain')}
            </Button>
            <Button
              ref={primaryRef}
              size="md"
              className="min-w-24"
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
      {!detecting && ready.length === 0 && (
        <p className="text-fg-muted pb-2 text-[13px] leading-5">
          {t('onboarding.noAgentFound')}
        </p>
      )}
      {(ready.length > 0 || available.length > 0) && (
        // Straight in the dialog, without a panel of its own; a long
        // catalogue scrolls with the content and the buttons stay put.
        <ul aria-label={t('onboarding.agentTitle')} className="-mt-1">
          {ready.map((profile) => (
            <AgentRow
              key={profile.id}
              icon={readAgentIcon(profile)}
              name={agentName(profile.alias)}
              ready
            >
              <span className="text-success-fg flex shrink-0 items-center gap-1.5 text-[13px]">
                <Check aria-hidden size={14} />
                {t('onboarding.agentReady')}
              </span>
            </AgentRow>
          ))}
          {available.map((agent) => (
            <AgentRow
              key={agent.id}
              icon={getDefaultAgentIcon(agent.id)}
              name={agent.displayName}
              ready={false}
            >
              {agent.status === 'ready' ? (
                // Installed, but no Profile for it yet: Settings adds one.
                <Button
                  variant="outline"
                  size="sm"
                  className="shrink-0"
                  onClick={() => openSettings('agent')}
                >
                  {t('onboarding.addAgent')}
                </Button>
              ) : agent.installHint ? (
                <Button
                  variant="ghost"
                  tone="info"
                  size="sm"
                  className="-mr-2 shrink-0"
                  title={agent.installHint}
                  onClick={() => copyInstall(agent.installHint)}
                >
                  <Copy aria-hidden />
                  {t('settings.copyInstallHint')}
                </Button>
              ) : (
                <span className="text-fg-subtle shrink-0 text-[13px]">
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
