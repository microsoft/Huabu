// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import React, { useCallback } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/Common/Button';
import { Select } from '@/components/Common/Select';
import { toast } from '@/components/Common/Toast';
import { Toggle } from '@/components/Common/Toggle';
import { CanaryRedeploySettings } from '@/components/Settings/CanaryRedeploySettings';
import { SettingRow } from '@/components/Settings/Common/SettingRow';
import { TurnNoticeSettings } from '@/components/Settings/sections/TurnNoticeSettings';
import { canCheckForUpdates, useAppUpdate } from '@/hooks/useAppUpdate';
import { getElectronBridge } from '@/hooks/useElectron';
import { useEffectiveInputMode } from '@/hooks/useInputMode';
import { supportedLngs, type SupportedLanguage } from '@/i18n';
import useCanvasStore from '@/store/canvasStore';
import { useManagesDeployment } from '@/store/identityStore';
import {
  useToolStore,
  type InputModePreference,
  type SpaceViewPreference,
} from '@/store/toolStore';
import { useWorkspaceStore } from '@/store/workspaceStore';
import { writeApplicationPreference } from '@/utils/desktopStorage';
import {
  resolveEffectiveSpaceView,
  useIsMobileViewport,
} from '@/utils/spaceRoute';

/** Native language names, shown regardless of the active UI language. */
const LANGUAGE_LABELS: Record<SupportedLanguage, string> = {
  en: 'English',
  'zh-CN': '简体中文',
  ru: 'Русский',
};

const LANGUAGE_OPTIONS = supportedLngs.map((lng) => ({
  value: lng,
  label: LANGUAGE_LABELS[lng],
}));

/**
 * General application settings. Desktop language changes persist before
 * updating i18next; browsers retain i18next's best-effort caching. Incoming
 * hydration never writes back to main. Minimap persists independently.
 *
 * Renders bare {@link SettingRow} entries; the parent supplies the card
 * wrapper so the General tab shows one flat list rather than redundant
 * one-row subsections.
 */
export const GeneralSettings: React.FC = () => {
  const { t, i18n } = useTranslation();
  const minimapEnabled = useCanvasStore((s) => s.minimapEnabled);
  const toggleMinimap = useCanvasStore((s) => s.toggleMinimap);
  const worldEnabled = useWorkspaceStore((s) => s.worldEnabled);
  const setWorldEnabled = useWorkspaceStore((s) => s.setWorldEnabled);
  const inputModePreference = useToolStore(
    (state) => state.inputModePreference,
  );
  const setInputModePreference = useToolStore(
    (state) => state.setInputModePreference,
  );
  const spaceViewPreference = useToolStore(
    (state) => state.spaceViewPreference,
  );
  const setSpaceViewPreference = useToolStore(
    (state) => state.setSpaceViewPreference,
  );
  const effectiveInputMode = useEffectiveInputMode();
  const isMobileViewport = useIsMobileViewport();
  const autoSpaceView = resolveEffectiveSpaceView('auto', isMobileViewport);
  const { status: updateStatus, check: checkForUpdates } = useAppUpdate();
  const updaterAvailable = !!getElectronBridge()?.updater;
  const eula = getElectronBridge()?.eula;
  const managesDeployment = useManagesDeployment();

  const current = (i18n.resolvedLanguage ?? i18n.language) as SupportedLanguage;

  const handleChange = useCallback(
    async (value: SupportedLanguage) => {
      try {
        if (getElectronBridge()?.tabs)
          writeApplicationPreference('huabu.language', value);
        await i18n.changeLanguage(value);
      } catch (error) {
        console.error('[settings] Could not change language:', error);
        toast(error instanceof Error ? error.message : String(error), {
          tone: 'danger',
        });
      }
    },
    [i18n],
  );

  return (
    <>
      <SettingRow
        title={t('settings.language')}
        description={t('settings.languageDescription')}
      >
        <Select
          appearance="field"
          options={LANGUAGE_OPTIONS}
          value={current}
          onChange={handleChange}
          title={t('settings.language')}
          ariaLabel={t('settings.language')}
        />
      </SettingRow>
      <SettingRow
        title={t('settings.defaultSpaceView')}
        description={t('settings.defaultSpaceViewDescription')}
      >
        <Select<SpaceViewPreference>
          appearance="field"
          options={[
            {
              value: 'auto',
              label: t('settings.automaticResolved', {
                mode: t(`settings.spaceView_${autoSpaceView}`),
              }),
            },
            { value: 'canvas', label: t('settings.spaceView_canvas') },
            { value: 'studio', label: t('settings.spaceView_studio') },
          ]}
          value={spaceViewPreference}
          onChange={setSpaceViewPreference}
          title={t('settings.defaultSpaceView')}
          ariaLabel={t('settings.defaultSpaceView')}
        />
      </SettingRow>
      <SettingRow
        title={t('settings.showMiniMap')}
        description={t('settings.miniMapDescription')}
      >
        <Toggle
          checked={minimapEnabled}
          onChange={toggleMinimap}
          label={
            minimapEnabled
              ? t('settings.hideMiniMap')
              : t('settings.showMiniMap')
          }
        />
      </SettingRow>
      <SettingRow
        title={t('settings.worldCanvas')}
        description={t('settings.worldCanvasDescription')}
      >
        <Toggle
          checked={worldEnabled}
          onChange={setWorldEnabled}
          label={
            worldEnabled
              ? t('settings.hideWorldCanvas')
              : t('settings.showWorldCanvas')
          }
        />
      </SettingRow>
      <TurnNoticeSettings />
      {updaterAvailable && (
        <SettingRow
          title={t('update.check')}
          description={
            updateStatus.state === 'not-available'
              ? t('update.currentVersion', { version: updateStatus.version })
              : t('update.settingsDescription')
          }
        >
          <Button
            variant="outline"
            tone="neutral"
            size="field"
            onClick={checkForUpdates}
            disabled={!canCheckForUpdates(updateStatus)}
          >
            {updateStatus.state === 'checking'
              ? t('update.checking')
              : t('update.check')}
          </Button>
        </SettingRow>
      )}
      {!updaterAvailable && managesDeployment && <CanaryRedeploySettings />}
      <SettingRow
        title={t('settings.inputMode')}
        description={t('settings.inputModeDescription')}
      >
        <Select<InputModePreference>
          appearance="field"
          options={[
            {
              value: 'auto',
              label: t('settings.automaticResolved', {
                mode: t(`settings.inputMode_${effectiveInputMode}`),
              }),
            },
            { value: 'mouse', label: t('settings.inputMode_mouse') },
            { value: 'pen', label: t('settings.inputMode_pen') },
            { value: 'finger', label: t('settings.inputMode_finger') },
          ]}
          value={inputModePreference}
          onChange={setInputModePreference}
          title={t('settings.inputMode')}
          ariaLabel={t('settings.inputMode')}
        />
      </SettingRow>
      {eula ? (
        <SettingRow
          title={t('settings.eula')}
          description={t('settings.eulaDescription')}
        >
          <Button
            variant="outline"
            size="field"
            onClick={() => {
              void eula.open().catch((error: unknown) => {
                console.error('[settings] Could not open EULA:', error);
                toast(error instanceof Error ? error.message : String(error), {
                  tone: 'danger',
                });
              });
            }}
          >
            {t('settings.viewEula')}
          </Button>
        </SettingRow>
      ) : null}
    </>
  );
};
