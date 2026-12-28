// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { updateSpaceAssistantSettings } from '@/api/spaceAssistant';
import { toast } from '@/components/Common/Toast';
import { Toggle } from '@/components/Common/Toggle';
import { SettingRow } from '@/components/Settings/Common/SettingRow';
import { useSpaceAssistantStore } from '@/store/spaceAssistantStore';

/** The switch that turns the Space Assistant on; it is off until a person chooses it. */
export function SpaceAssistantSettings() {
  const { t } = useTranslation();
  const enabled = useSpaceAssistantStore((state) => state.enabled);
  const loaded = useSpaceAssistantStore((state) => state.loaded);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    void useSpaceAssistantStore.getState().load();
  }, []);

  const save = useCallback(async (next: boolean) => {
    const store = useSpaceAssistantStore.getState();
    const previous = store.enabled;
    store.setEnabled(next);
    setSaving(true);
    try {
      const saved = await updateSpaceAssistantSettings({ enabled: next });
      store.setEnabled(saved.enabled);
    } catch (error) {
      store.setEnabled(previous);
      toast(error instanceof Error ? error.message : String(error), {
        tone: 'danger',
      });
    } finally {
      setSaving(false);
    }
  }, []);

  return (
    <SettingRow
      title={t('spaceAssistant.name')}
      description={t('spaceAssistant.settingsHint')}
    >
      <Toggle
        checked={enabled}
        onChange={(next) => void save(next)}
        disabled={!loaded || saving}
        label={t('spaceAssistant.name')}
      />
    </SettingRow>
  );
}
