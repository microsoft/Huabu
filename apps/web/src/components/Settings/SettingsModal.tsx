// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { FloatingFocusManager, useFloating } from '@floating-ui/react';
import { ArrowLeft, X } from 'lucide-react';
import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/Common/Button';
import { ownsEscape } from '@/components/Common/dialogEscape';
import { SettingRow } from '@/components/Settings/Common/SettingRow';
import { SettingSection } from '@/components/Settings/Common/SettingSection';
import { useAcpProfilesStore } from '@/store/acpProfilesStore';
import { useDeploymentReadinessStore } from '@/store/deploymentReadinessStore';
import { useLLMStore } from '@/store/llmStore';
import {
  useSettingsUiStore,
  type SettingsTabId,
} from '@/store/settingsUiStore';

import { AgentDefaultsSettings } from './agent-profiles/AgentDefaultsSettings';
import {
  ExternalAgentsSettings,
  type ExternalAgentsNavigation,
} from './agent-profiles/ExternalAgentsSettings';
import { DeploymentReadinessNotice } from './DeploymentReadinessNotice';
import { AgentBehaviorSettings } from './sections/AgentBehaviorSettings';
import { CanvasSettings } from './sections/CanvasSettings';
import { ConversationMaintenance } from './sections/ConversationMaintenance';
import { ExternalAgentRuntimeSettings } from './sections/ExternalAgentRuntimeSettings';
import { GeneralSettings } from './sections/GeneralSettings';
import { HomeFolderSettings } from './sections/HomeFolderSettings';
import { LLMSettings } from './sections/LLMSettings';
import { PeopleSettings } from './sections/PeopleSettings';
import { ServicesSettings } from './sections/ServicesSettings';
import { TurnNoticeSettings } from './sections/TurnNoticeSettings';
import { getElectronBridge } from '../../hooks/useElectron';
import {
  useIdentityStore,
  useManagesDeployment,
} from '../../store/identityStore';
import { useWorkspaceStore } from '../../store/workspaceStore';
import { remoteServerHost } from '../Onboarding/remoteServer';
import { useOpenHomeFolderSettings } from '../Workspace/useOpenHomeFolderSettings';

interface TabDef {
  id: Exclude<SettingsTabId, 'workspace' | 'builtIn'>;
  /** i18n key for the tab label. */
  labelKey:
    | 'settings.general'
    | 'settings.devicesAndAgents'
    | 'settings.agentSettings'
    | 'settings.services'
    | 'settings.people'
    | 'settings.canvasSettings';
}

const CARD_STACK = 'flex flex-col gap-3 [&_section]:mb-0';

const TABS: TabDef[] = [
  { id: 'agent', labelKey: 'settings.devicesAndAgents' },
  { id: 'agentSettings', labelKey: 'settings.agentSettings' },
  { id: 'services', labelKey: 'settings.services' },
  { id: 'canvas', labelKey: 'settings.canvasSettings' },
  { id: 'general', labelKey: 'settings.general' },
];
const PEOPLE_TAB: TabDef = { id: 'people', labelKey: 'settings.people' };

function navigationTab(page: SettingsTabId): TabDef['id'] {
  if (page === 'workspace') return 'general';
  if (page === 'builtIn') return 'agentSettings';
  return page;
}

/**
 * The build version split where it may wrap: after `-` / `+` and before the
 * `g<sha>` part, so `v0.9.2-nightly.20261120.g544c579` wraps between its
 * parts in the narrow rail instead of overflowing it. Rendered with `<wbr>`,
 * which keeps the selected and copied text identical to the version.
 */
const APP_VERSION_PARTS = `v${__APP_VERSION__}`.split(
  /(?<=[-+])|(?<=\.)(?=g[0-9a-f]{7})/,
);

interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
}

/**
 * Tabbed settings dialog with a desktop rail, compact top navigation in
 * narrow windows, and an independently scrollable content pane.
 *
 * Each tab renders its owned Settings surface:
 *  - **Devices and Agents** — device connections and grouped Profiles
 *  - **Agent settings** — Utility Agent, Built-In Pi, behavior and notices
 *  - **Services** — manifest-driven image, search, transcript, and OCR providers
 *  - **Canvas** — Space view, minimap, input, and edge tags
 *  - **General** — application preferences, Home folder and maintenance
 *
 * The app version stays in navigation, independent of the active page.
 */
export const SettingsModal: React.FC<SettingsModalProps> = ({
  isOpen,
  onClose,
}) => {
  const { t } = useTranslation();
  const identity = useIdentityStore((s) => s.identity);
  const admin = identity?.owner === true;
  const showsReadiness = useManagesDeployment();
  const capabilities = useWorkspaceStore((s) => s.capabilities);
  const canChangeWorkspace = capabilities?.canChangeWorkspace === true;
  const namedWorkspaces = capabilities?.namedWorkspaces === true;
  const homeTitle = t(
    namedWorkspaces ? 'settings.workspaces' : 'settings.homeFolder',
  );
  const workspacePath = useWorkspaceStore((s) => s.workspacePath);
  const workspaceName = useWorkspaceStore((s) => s.workspaceName);
  const workspaceId = useWorkspaceStore((s) => s.workspaceId);
  const mode = useWorkspaceStore((s) => s.mode);
  const workspaceReady = useWorkspaceStore((s) => s.isReady);
  const managedMaintenance =
    !canChangeWorkspace &&
    admin &&
    capabilities?.conversationMaintenance === true;
  const canMaintainHistory =
    workspaceReady &&
    (managedMaintenance ||
      (admin &&
        canChangeWorkspace &&
        mode === 'free' &&
        !namedWorkspaces &&
        !!workspacePath &&
        remoteServerHost() === null));
  const openHomeFolderSettings = useOpenHomeFolderSettings();
  // A desktop Space tab cannot change Workspace; its Home view does.
  const forwardsWorkspaceTab =
    getElectronBridge()?.tabs?.context.role === 'space';
  const tabs = [
    ...TABS,
    ...(identity?.provider === 'bubble' && admin ? [PEOPLE_TAB] : []),
  ];
  const llmInit = useLLMStore((s) => s.init);
  const acpInit = useAcpProfilesStore((s) => s.init);
  const loadDeploymentReadiness = useDeploymentReadinessStore((s) => s.load);
  const requestedTab = useSettingsUiStore((s) => s.requestedTab);
  const clearRequestedTab = useSettingsUiStore((s) => s.clearRequestedTab);
  const [selectedTab, setSelectedTab] = useState<SettingsTabId>(TABS[0].id);
  const targetTab = (isOpen && requestedTab) || selectedTab;
  let activeTab = targetTab;
  if (!admin && targetTab === 'people') activeTab = 'agentSettings';
  if (
    targetTab === 'workspace' &&
    (!canChangeWorkspace || forwardsWorkspaceTab)
  ) {
    // Older managed Disk links opened a maintenance-only Workspace page.
    activeTab = managedMaintenance ? 'general' : 'agentSettings';
  }
  const parentTab = navigationTab(activeTab);
  const isAgentTab = activeTab === 'agentSettings' || activeTab === 'builtIn';
  const [externalAgentsNavigation, setExternalAgentsNavigation] =
    useState<ExternalAgentsNavigation | null>(null);
  const titleId = useId();
  const contentHeadingRef = useRef<HTMLHeadingElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const { refs, context } = useFloating({ open: isOpen });

  const handleExternalAgentsNavigationChange = useCallback(
    (navigation: ExternalAgentsNavigation | null) => {
      setExternalAgentsNavigation(navigation);
    },
    [],
  );

  // Deep-link support: a caller (e.g. the chat "Add agent" row) can ask
  // to open Settings on a specific tab via `settingsUiStore.open(tab)`.
  // Apply it once per open, then clear it so a later plain open() keeps
  // the tab the user last viewed.
  useEffect(() => {
    if (isOpen && requestedTab) {
      setSelectedTab(activeTab);
      clearRequestedTab();
    }
  }, [isOpen, requestedTab, activeTab, clearRequestedTab]);

  useEffect(() => {
    if (!isOpen && activeTab !== parentTab) setSelectedTab(parentTab);
  }, [isOpen, activeTab, parentTab]);

  const needsWorkspace =
    !workspaceReady &&
    activeTab !== 'general' &&
    activeTab !== 'canvas' &&
    activeTab !== 'workspace';

  useEffect(() => {
    if (!isOpen || !showsReadiness) return;
    void loadDeploymentReadiness();
  }, [isOpen, showsReadiness, loadDeploymentReadiness]);

  // Load each registry only when its owning tab is visible.
  useEffect(() => {
    if (!isOpen || !workspaceReady) return;
    if (activeTab === 'agent' || activeTab === 'agentSettings') void acpInit();
    if (activeTab === 'builtIn') {
      void llmInit();
    }
  }, [isOpen, workspaceReady, activeTab, admin, llmInit, acpInit]);

  // Close on Escape.
  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      // Escape that ends an IME composition belongs to the field.
      if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229) return;
      // A dialog opened from Settings takes it; one Settings was opened over
      // (the first-run guide) does not.
      if (ownsEscape(refs.floating.current)) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [isOpen, onClose, refs.floating]);

  useEffect(() => {
    // Initial focus belongs to the manager so it can remember the opener.
    // Once inside, changing the page announces its new heading as before.
    if (isOpen && refs.floating.current?.contains(document.activeElement)) {
      contentHeadingRef.current?.focus();
    }
  }, [isOpen, activeTab, refs.floating]);

  useEffect(() => {
    if (externalAgentsNavigation) contentHeadingRef.current?.focus();
  }, [externalAgentsNavigation]);

  if (!isOpen) return null;

  const navigation =
    activeTab !== parentTab
      ? {
          title:
            activeTab === 'workspace' ? homeTitle : t('settings.builtInPi'),
          onBack: () => setSelectedTab(parentTab),
        }
      : activeTab === 'agent'
        ? externalAgentsNavigation
        : null;
  const contentTitle =
    navigation?.title ??
    t(tabs.find((tab) => tab.id === parentTab)?.labelKey ?? 'settings.general');

  return (
    <div className="fixed inset-0 top-[var(--window-chrome-height,0px)] z-50 flex items-center justify-center p-3 sm:p-6">
      {/* Backdrop */}
      {/* Backdrop: a soft, token-based frosted scrim (theme-aware) rather
          than a flat dark wash, so it harmonises with the bright title
          bar (when visible) and the white dialog panel. */}
      <div
        ref={backdropRef}
        role="presentation"
        className="animate-in fade-in bg-bg-default/80 absolute inset-0 backdrop-blur-sm duration-200"
        onClick={onClose}
      />

      {/* Dialog */}
      <FloatingFocusManager
        context={context}
        initialFocus={contentHeadingRef}
        restoreFocus
        outsideElementsInert
        getInsideElements={() =>
          backdropRef.current ? [backdropRef.current] : []
        }
        closeOnFocusOut={false}
      >
        <div
          ref={refs.setFloating}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          tabIndex={-1}
          className="animate-in fade-in zoom-in-95 border-edge-default bg-surface text-fg-default shadow-bottom relative flex h-[80dvh] max-h-160 w-full max-w-3xl flex-col overflow-hidden rounded-xl border duration-200 focus:outline-none sm:flex-row"
        >
          {/* Left tab rail */}
          <nav
            aria-labelledby={titleId}
            className="border-edge-default bg-sidebar grid w-full shrink-0 grid-cols-2 gap-0.5 border-b px-3 py-3 sm:flex sm:w-48 sm:flex-col sm:border-r sm:border-b-0"
          >
            <h2
              id={titleId}
              className="text-fg-default row-start-1 mb-2 flex h-7 shrink-0 items-center px-2 text-sm font-semibold"
            >
              {t('settings.title')}
            </h2>
            {tabs.map(({ id, labelKey }) => {
              const active = id === parentTab;
              return (
                <Button
                  key={id}
                  variant="ghost"
                  tone="neutral"
                  size="md"
                  onClick={() => setSelectedTab(id)}
                  aria-current={active ? 'page' : undefined}
                  className={`focus-visible:outline-info min-h-8 w-full justify-center gap-2 rounded-md px-2 py-0 text-center text-[13px] focus-visible:outline-2 focus-visible:outline-offset-2 sm:justify-start sm:text-left ${
                    active
                      ? 'bg-sidebar-selected text-fg-default enabled:hover:bg-sidebar-selected font-medium'
                      : 'text-fg-muted enabled:hover:text-fg-default font-normal'
                  }`}
                >
                  <span className="truncate">{t(labelKey)}</span>
                </Button>
              );
            })}

            {/*
             * App version in the desktop rail footer or mobile title row: a product-wide
             * fact, not a General-tab setting, so it lives here (decoupled
             * from any tab) as a muted signature rather than mixed in with
             * editable preferences. `__APP_VERSION__` is this build's
             * identity, inlined at build time by scripts/build-version.mjs
             * (`X.Y.Z+g<sha7>` or `X.Y.Z-nightly.<date>.g<sha7>`).
             */}
            <span className="text-fg-muted col-start-2 row-start-1 mb-2 self-center justify-self-end px-2 font-mono text-[11px] select-text sm:mt-auto sm:mb-0 sm:self-auto sm:pt-4">
              {APP_VERSION_PARTS.map((part, index) => (
                <React.Fragment key={index}>
                  {index > 0 && <wbr />}
                  {part}
                </React.Fragment>
              ))}
            </span>
          </nav>

          {/* Right content pane */}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <header className="flex h-[52px] shrink-0 items-center justify-between px-4 py-3 sm:px-5">
              <div className="flex min-w-0 items-center gap-1.5">
                {navigation && (
                  <Button
                    variant="ghost"
                    tone="neutral"
                    size="sm"
                    iconOnly
                    title={t(
                      activeTab === 'workspace'
                        ? 'workspace.back'
                        : 'settings.backToAgents',
                    )}
                    onClick={navigation.onBack}
                  >
                    <ArrowLeft />
                  </Button>
                )}
                <h3
                  ref={contentHeadingRef}
                  tabIndex={-1}
                  className="text-fg-default truncate text-sm font-semibold outline-none"
                >
                  {contentTitle}
                </h3>
              </div>
              <Button
                variant="ghost"
                tone="neutral"
                size="md"
                iconOnly
                onClick={onClose}
                className="text-fg-subtle enabled:hover:text-fg-default focus-visible:outline-info h-7 w-7 shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2"
                aria-label={t('actions.close')}
              >
                <X size={16} />
              </Button>
            </header>

            <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-0 pb-4 sm:px-5">
              {showsReadiness && <DeploymentReadinessNotice />}
              {needsWorkspace && (
                <p className="text-fg-muted px-0.5 text-[13px]">
                  {t('settings.needsHomeFolder')}
                </p>
              )}
              {activeTab === 'general' && (
                <div className={CARD_STACK}>
                  {canChangeWorkspace && (
                    <SettingSection>
                      <SettingRow
                        title={homeTitle}
                        description={
                          (namedWorkspaces ? workspaceName : workspacePath) ??
                          undefined
                        }
                        className="[overflow-wrap:anywhere]"
                      >
                        <Button
                          variant="outline"
                          size="field"
                          onClick={
                            forwardsWorkspaceTab
                              ? openHomeFolderSettings
                              : () => setSelectedTab('workspace')
                          }
                        >
                          {t('settings.manageHome')}
                        </Button>
                      </SettingRow>
                    </SettingSection>
                  )}
                  <GeneralSettings />
                  {canMaintainHistory && (
                    <ConversationMaintenance
                      key={workspaceId ?? workspacePath}
                    />
                  )}
                </div>
              )}
              {activeTab === 'canvas' && (
                <div className={CARD_STACK}>
                  <CanvasSettings />
                </div>
              )}
              {activeTab === 'agent' && !needsWorkspace && (
                <ExternalAgentsSettings
                  onNavigationChange={handleExternalAgentsNavigationChange}
                />
              )}
              {activeTab === 'workspace' && <HomeFolderSettings />}
              {activeTab === 'people' && identity?.owner && !needsWorkspace && (
                <PeopleSettings />
              )}
              {activeTab === 'agentSettings' && (
                <SettingSection>
                  <TurnNoticeSettings />
                </SettingSection>
              )}
              {isAgentTab &&
                !needsWorkspace &&
                (activeTab === 'builtIn' ? (
                  <LLMSettings />
                ) : (
                  <>
                    <AgentDefaultsSettings />
                    <SettingSection
                      title={t('settings.agentBehavior')}
                      collapsible
                      defaultCollapsed
                      keepMounted
                    >
                      <AgentBehaviorSettings />
                    </SettingSection>
                    <SettingSection
                      title={t('settings.externalAgentRuntime')}
                      collapsible
                      defaultCollapsed
                      keepMounted
                    >
                      <ExternalAgentRuntimeSettings />
                    </SettingSection>
                    <SettingSection
                      title={t('settings.builtInPi')}
                      collapsible
                      defaultCollapsed
                      keepMounted
                    >
                      <SettingRow
                        title={t('settings.builtInPiConfiguration')}
                        description={t('settings.builtInPiChatSetup')}
                      >
                        <Button
                          variant="outline"
                          size="field"
                          aria-label={t('settings.builtInPiConfigure')}
                          onClick={() => setSelectedTab('builtIn')}
                        >
                          {t('settings.configure')}
                        </Button>
                      </SettingRow>
                    </SettingSection>
                  </>
                ))}
              {activeTab === 'services' && !needsWorkspace && (
                <>
                  <p className="text-fg-muted mb-4 px-1 text-xs">
                    {t('settings.servicesDescription')}
                  </p>
                  <div className={CARD_STACK} data-testid="service-sections">
                    <ServicesSettings />
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      </FloatingFocusManager>
    </div>
  );
};
