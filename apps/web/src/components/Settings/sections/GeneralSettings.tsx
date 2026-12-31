// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import React, { useCallback } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/Common/Button';
import { Select } from '@/components/Common/Select';
import { toast } from '@/components/Common/Toast';
import { CanaryRedeploySettings } from '@/components/Settings/CanaryRedeploySettings';
import { SettingRow } from '@/components/Settings/Common/SettingRow';
import { SettingSection } from '@/components/Settings/Common/SettingSection';
import { canCheckForUpdates, useAppUpdate } from '@/hooks/useAppUpdate';
import { getElectronBridge } from '@/hooks/useElectron';
import { changeLanguage, LANGUAGE_OPTIONS } from '@/i18n/language';
import { useManagesDeployment } from '@/store/identityStore';

import type { SupportedLanguage } from '@/i18n';

/**
 * General application settings. Desktop language changes persist before
 * updating i18next; browsers retain i18next's best-effort caching. Incoming
 * hydration never writes back to main.
 */
export const GeneralSettings: React.FC = () => {
  const { t, i18n } = useTranslation();
  const { status: updateStatus, check: checkForUpdates } = useAppUpdate();
  const updaterAvailable = !!getElectronBridge()?.updater;
  const eula = getElectronBridge()?.eula;
  const managesDeployment = useManagesDeployment();

  const current = (i18n.resolvedLanguage ?? i18n.language) as SupportedLanguage;

  const handleChange = useCallback(async (value: SupportedLanguage) => {
    try {
      await changeLanguage(value);
    } catch (error) {
      console.error('[settings] Could not change language:', error);
      toast(error instanceof Error ? error.message : String(error), {
        tone: 'danger',
      });
    }
  }, []);

  return (
    <>
      <SettingSection>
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
      </SettingSection>
      {updaterAvailable && (
        <SettingSection>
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
        </SettingSection>
      )}
      {!updaterAvailable && managesDeployment && <CanaryRedeploySettings />}
      {eula ? (
        <SettingSection>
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
                  toast(
                    error instanceof Error ? error.message : String(error),
                    {
                      tone: 'danger',
                    },
                  );
                });
              }}
            >
              {t('settings.viewEula')}
            </Button>
          </SettingRow>
        </SettingSection>
      ) : null}
    </>
  );
};
