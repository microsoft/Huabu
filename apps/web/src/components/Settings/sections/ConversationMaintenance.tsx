// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useEffect, useId, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { conversationMaintenance } from '../../../api/workspace';
import { Button } from '../../Common/Button';
import { Input } from '../../Common/Input';
import { Select } from '../../Common/Select';
import { textInputClassName } from '../../Common/TextInput';
import { Toggle } from '../../Common/Toggle';
import { SettingControl } from '../Common/SettingControl';
import { SettingRow } from '../Common/SettingRow';
import { SettingSection } from '../Common/SettingSection';

import type {
  HistoryAction,
  HistoryResult,
  HistorySettings,
} from '@huabu/shared';

function formatBytes(bytes: number) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let index = 0;
  while (bytes >= 1024 && index < units.length - 1) {
    bytes /= 1024;
    index++;
  }
  return `${bytes.toLocaleString(undefined, { maximumFractionDigits: 1 })} ${units[index]}`;
}

function Report({ last }: { last: HistoryResult }) {
  const { t } = useTranslation();
  const action = last.preview
    ? 'preview'
    : last.mode === 'archive'
      ? 'transferred'
      : 'deleted';
  return (
    <>
      <p>
        {t('settings.history.result', {
          at: new Date(last.at).toLocaleString(),
          action: t(`settings.history.${action}`),
          size: formatBytes(last.bytes),
        })}
      </p>
      <details className="mt-1 space-y-1">
        <summary className="text-fg-default cursor-pointer">
          {t('settings.history.details')}
        </summary>
        <p>
          {t('settings.history.total', {
            count: last.completed,
            skipped: last.skipped,
            failed: last.failed,
          })}
        </p>
        {(['conversations', 'attachments'] as const).map((key) => {
          const item = last[key];
          return (
            item && (
              <p key={key}>
                {t(`settings.history.${key}`)}:{' '}
                {t('settings.history.item', {
                  count: item.completed,
                  size: formatBytes(item.bytes),
                  skipped: item.skipped,
                  failed: item.failed,
                })}
              </p>
            )
          );
        })}
        {(['restored', 'expired'] as const).map((key) => {
          const item = last[key];
          return (
            item && (
              <p key={key}>
                {t(`settings.history.${key}`, {
                  count: item.count,
                  size: formatBytes(item.bytes),
                })}
              </p>
            )
          );
        })}
      </details>
    </>
  );
}

function TimeZoneSelect({
  zone,
  disabled,
  onChange,
}: {
  zone: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const { t } = useTranslation();
  const options = useMemo(() => {
    // UTC and stored aliases aren't always in the browser's canonical list.
    const zones = new Set([
      'UTC',
      zone,
      ...(Intl.supportedValuesOf?.('timeZone') ?? []),
    ]);
    return Array.from(zones, (value) => ({ value, label: value }));
  }, [zone]);
  return (
    <SettingControl className="w-44 grow">
      <Select
        ariaLabel={t('settings.history.zone')}
        appearance="field"
        className="w-full"
        align="bottom-right"
        value={zone}
        options={options}
        disabled={disabled}
        onChange={onChange}
      />
    </SettingControl>
  );
}

export function ConversationMaintenance() {
  const { t } = useTranslation();
  const timeId = useId();
  const [state, setState] = useState<HistorySettings>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [offline, setOffline] = useState(false);
  const running = state?.running;
  const loaded = !!state;
  useEffect(() => {
    if (busy) return;
    let closed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const data = await conversationMaintenance();
        if (!closed) {
          setState(data);
          setOffline(false);
        }
      } catch {
        if (!closed) setOffline(true);
      } finally {
        if (!closed)
          timer = setTimeout(() => void refresh(), running ? 1500 : 15000);
      }
    }
    if (loaded)
      timer = setTimeout(() => void refresh(), running ? 1500 : 15000);
    else void refresh();
    return () => {
      closed = true;
      clearTimeout(timer);
    };
  }, [busy, running, loaded]);

  const disabled = busy || running || offline;
  async function update(action: HistoryAction) {
    if (disabled) return;
    setBusy(true);
    setFailed(false);
    try {
      setState(await conversationMaintenance(action));
    } catch {
      setFailed(true);
      setState(undefined);
    } finally {
      setBusy(false);
    }
  }

  const error = (failed || offline) && (
    <p role="alert" className="text-danger px-3.5 py-2 text-xs">
      {t('settings.history.error')}
    </p>
  );
  if (!state) return error || null;
  const { revision, enabled, time, stage, last, legacySweep } = state;
  const zone =
    state.zone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const automatic = (nextEnabled: boolean, nextTime = time, nextZone = zone) =>
    void update({
      action: 'automatic',
      enabled: nextEnabled,
      time: nextTime,
      zone: nextZone,
      revision,
    });
  return (
    <>
      <SettingSection title={t('settings.history.title')}>
        <SettingRow
          title={t('settings.history.automatic')}
          description={t(
            state.attachmentsAvailable === false
              ? 'settings.history.logsOnly'
              : 'settings.history.scope',
          )}
        >
          <Toggle
            label={t('settings.history.automatic')}
            checked={enabled}
            disabled={disabled}
            onChange={automatic}
          />
        </SettingRow>
        {state.previousSchedule && (
          <p className="text-fg-muted px-3.5 py-2 text-xs">
            {t('settings.history.previousSchedule')}
          </p>
        )}
        {(legacySweep === 'on' || legacySweep === 'report') && (
          <p className="text-warning px-3.5 py-2 text-xs">
            {t('settings.history.legacy')}
          </p>
        )}
        {enabled && (
          <SettingRow
            title={t('settings.history.daily')}
            labelFor={timeId}
            density="compact"
            className="gap-3"
          >
            <div className="flex max-w-full flex-wrap items-center gap-2">
              <Input
                id={timeId}
                type="time"
                className={textInputClassName({ size: 'field' })}
                disabled={disabled}
                key={revision}
                defaultValue={time}
                onBlur={(event) => {
                  const input = event.currentTarget;
                  if (!input.value || !input.validity.valid) input.value = time;
                  if (input.value !== time) automatic(true, input.value);
                }}
              />
              <TimeZoneSelect
                zone={zone}
                disabled={disabled}
                onChange={(value) => automatic(true, time, value)}
              />
            </div>
          </SettingRow>
        )}
      </SettingSection>
      <SettingSection>
        <SettingRow
          title={
            <span role="status">
              {running && stage
                ? t(`settings.history.${stage}`)
                : t('settings.history.manual')}
            </span>
          }
        >
          <Button
            variant="outline"
            disabled={disabled}
            onClick={() => void update({ action: 'cleanup', revision })}
          >
            {running
              ? t('settings.history.running')
              : t('settings.history.run')}
          </Button>
        </SettingRow>
        <div className="text-fg-muted px-3.5 py-2 text-xs" role="status">
          {last ? <Report last={last} /> : t('settings.history.never')}
        </div>
        {last?.failureReason && (
          <p role="alert" className="text-danger px-3.5 py-2 text-xs">
            {t(`settings.history.${last.failureReason}`)}
          </p>
        )}
        {error}
      </SettingSection>
    </>
  );
}
