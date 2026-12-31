// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useTranslation } from 'react-i18next';

import { Select } from '@/components/Common/Select';
import { toast } from '@/components/Common/Toast';
import { Toggle } from '@/components/Common/Toggle';
import { SettingRow } from '@/components/Settings/Common/SettingRow';
import { SettingSection } from '@/components/Settings/Common/SettingSection';
import { useEffectiveInputMode } from '@/hooks/useInputMode';
import useCanvasStore from '@/store/canvasStore';
import {
  useToolStore,
  type InputModePreference,
  type SpaceViewPreference,
} from '@/store/toolStore';
import {
  useEdgeTagsEnabled,
  writeEdgeTagsEnabled,
} from '@/utils/edgeTagPreference';
import {
  resolveEffectiveSpaceView,
  useIsMobileViewport,
} from '@/utils/spaceRoute';

export function CanvasSettings() {
  const { t } = useTranslation();
  const minimapEnabled = useCanvasStore((s) => s.minimapEnabled);
  const toggleMinimap = useCanvasStore((s) => s.toggleMinimap);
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
  const edgeTags = useEdgeTagsEnabled();

  return (
    <>
      <SettingSection>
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
      </SettingSection>
      <SettingSection>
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
      </SettingSection>
      <SettingSection>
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
      </SettingSection>
      <SettingSection>
        <SettingRow
          title={t('settings.showEdgeTags')}
          description={t('settings.showEdgeTagsDescription')}
        >
          <Toggle
            checked={edgeTags}
            onChange={(on) => {
              try {
                writeEdgeTagsEnabled(on);
              } catch (error) {
                toast(error instanceof Error ? error.message : String(error), {
                  tone: 'danger',
                });
              }
            }}
            label={t('settings.showEdgeTags')}
          />
        </SettingRow>
      </SettingSection>
    </>
  );
}
