// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { conversationMaintenance } from '../../../api/workspace';
import { Button } from '../../Common/Button';
import { Input } from '../../Common/Input';
import { Modal } from '../../Common/Modal';
import { TextInput } from '../../Common/TextInput';
import { Toggle } from '../../Common/Toggle';
import { SettingSection } from '../Common/SettingSection';

import type { HistorySettings, HistoryAction } from '@huabu/shared';

export function ConversationMaintenance({
  managed = false,
}: {
  managed?: boolean;
}) {
  const { t } = useTranslation();
  const group = useId();
  const [state, setState] = useState<HistorySettings>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [offline, setOffline] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [draft, setDraft] = useState<string>();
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

  async function update(action: HistoryAction) {
    setBusy(true);
    setFailed(false);
    try {
      setState(await conversationMaintenance(action));
      if (
        action.action === 'directory' ||
        action.action === 'pick' ||
        action.action === 'delete'
      )
        setDraft(undefined);
    } catch {
      setFailed(true);
      setState(undefined);
    } finally {
      setBusy(false);
    }
  }
  if (!state)
    return failed || offline ? (
      <p role="alert" className="text-danger">
        {t('settings.history.error')}
      </p>
    ) : null;
  const { revision, mode, enabled, time, directory, last } = state;
  const disabled = busy || running || offline;
  const changed = draft !== undefined && draft !== directory;
  const missing = mode === 'archive' && (!directory || changed);
  return (
    <SettingSection title={t('settings.history.title')} bare>
      <div className="text-fg-default border-edge-default space-y-3 rounded-lg border p-3 text-sm">
        <fieldset disabled={disabled} className="space-y-2">
          <legend className="text-fg-muted mb-2 text-xs">
            {t('settings.history.scope')}
          </legend>
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name={group}
              checked={mode === 'archive'}
              onChange={() => void update({ action: 'archive', revision })}
            />
            {t('settings.history.archive')}
          </label>
          {mode === 'archive' &&
            (managed ? (
              <div className="space-y-2 pl-5">
                <label
                  className="text-fg-muted block text-xs"
                  htmlFor={`${group}-directory`}
                >
                  {t('settings.history.directory')}
                </label>
                <div className="flex flex-wrap items-center gap-2">
                  <TextInput
                    id={`${group}-directory`}
                    mono
                    size="field"
                    wrapperClassName="min-w-0 flex-1"
                    className="w-full"
                    placeholder={t('settings.history.empty')}
                    value={draft ?? directory ?? ''}
                    onChange={(event) => setDraft(event.target.value)}
                  />
                  <Button
                    variant="outline"
                    disabled={!changed || !draft?.trim()}
                    onClick={() =>
                      draft &&
                      void update({
                        action: 'directory',
                        path: draft,
                        revision,
                      })
                    }
                  >
                    {t('actions.save')}
                  </Button>
                </div>
                <p className="text-fg-muted text-xs">
                  {t('settings.history.directoryHint')}
                </p>
              </div>
            ) : (
              <div className="flex items-center gap-2 pl-5">
                <span className="text-fg-muted min-w-0 flex-1 text-xs break-all">
                  {directory ?? t('settings.history.empty')}
                </span>
                <Button
                  variant="outline"
                  onClick={() => void update({ action: 'pick', revision })}
                >
                  {t('settings.history.pick')}
                </Button>
              </div>
            ))}
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name={group}
              checked={mode === 'delete'}
              onChange={() => setConfirm(true)}
            />
            {t('settings.history.delete')}
          </label>
          <p className="text-fg-muted pl-5 text-xs">
            {mode === 'delete'
              ? t('settings.history.warning')
              : t('settings.history.privacy')}
          </p>
        </fieldset>
        <div className="flex flex-wrap items-center gap-2">
          <Toggle
            label={t('settings.history.daily')}
            disabled={disabled || missing}
            checked={enabled}
            onChange={(value) =>
              void update({
                action: 'schedule',
                enabled: value,
                time,
                revision,
              })
            }
          />
          {t('settings.history.daily')}
          <Input
            type="time"
            className="border-edge-default bg-surface rounded border px-2 py-1"
            aria-label={t('settings.history.daily')}
            disabled={disabled}
            key={time}
            defaultValue={time}
            onBlur={(e) => {
              if (!e.target.value) e.target.value = time;
              if (e.target.value !== time)
                void update({
                  action: 'schedule',
                  enabled,
                  time: e.target.value,
                  revision,
                });
            }}
          />
          <span className="text-fg-muted text-xs">{state.zone}</span>
          <Button
            className="ml-auto"
            disabled={disabled || missing}
            onClick={() => void update({ action: 'run', revision })}
          >
            {running
              ? t('settings.history.running')
              : t('settings.history.run')}
          </Button>
        </div>
        <div role="status" className="text-fg-muted text-xs">
          {last
            ? t('settings.history.result', {
                at: new Date(last.at).toLocaleString(),
                action:
                  last.mode === 'archive'
                    ? t('settings.history.transferred')
                    : t('settings.history.deleted'),
                count: last.completed,
                skipped: last.skipped,
                failed: last.failed,
                size: (last.bytes / 1048576).toFixed(2),
              })
            : t('settings.history.never')}
        </div>
        {(failed || offline) && (
          <p role="alert" className="text-danger text-xs">
            {t('settings.history.error')}
          </p>
        )}
      </div>
      <Modal
        isOpen={confirm}
        title={t('settings.history.delete')}
        description={t('settings.history.confirm')}
        onClose={() => setConfirm(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirm(false)}>
              {t('actions.cancel')}
            </Button>
            <Button
              tone="danger"
              onClick={() => {
                setConfirm(false);
                void update({ action: 'delete', confirmed: true, revision });
              }}
            >
              {t('settings.history.accept')}
            </Button>
          </>
        }
      />
    </SettingSection>
  );
}
