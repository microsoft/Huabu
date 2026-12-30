// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { conversationMaintenance } from '../../../api/workspace';
import { Button } from '../../Common/Button';
import { Input } from '../../Common/Input';
import { Modal } from '../../Common/Modal';
import { textInputClassName } from '../../Common/TextInput';
import { Toggle } from '../../Common/Toggle';
import { SettingSection } from '../Common/SettingSection';

import type {
  HistorySettings,
  HistoryAction,
  HistoryResult,
} from '@huabu/shared';

type Policy = NonNullable<HistorySettings['policy']>;

function validDays(days: number, min: number) {
  return Number.isInteger(days) && days >= min && days <= 3650;
}

function Days({
  label,
  value,
  min,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  onChange: (days: number) => void;
}) {
  const { t } = useTranslation();
  const invalid = !validDays(value, min);
  return (
    <label className="text-fg-muted flex flex-wrap items-center gap-2 text-xs">
      {label}
      <Input
        type="number"
        min={min}
        max={3650}
        step={1}
        required
        aria-label={label}
        aria-invalid={invalid}
        className={textInputClassName({ className: 'w-20' })}
        value={Number.isNaN(value) ? '' : value}
        onChange={(e) => onChange(e.currentTarget.valueAsNumber)}
      />
      {invalid && (
        <span className="text-danger">
          {t('settings.history.range', { min })}
        </span>
      )}
    </label>
  );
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
          count: last.completed,
          skipped: last.skipped,
          failed: last.failed,
          size: last.bytes.toLocaleString(),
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
                size: item.bytes.toLocaleString(),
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
                size: item.bytes.toLocaleString(),
              })}
            </p>
          )
        );
      })}
    </>
  );
}

export function ConversationMaintenance() {
  const { t } = useTranslation();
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

  async function update(action: HistoryAction) {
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
  if (!state)
    return failed || offline ? (
      <p role="alert" className="text-danger">
        {t('settings.history.error')}
      </p>
    ) : null;
  return (
    <MaintenanceForm
      key={state.revision}
      state={state}
      disabled={busy || state.running || offline}
      failed={failed || offline}
      update={update}
    />
  );
}

function MaintenanceForm({
  state,
  disabled,
  failed,
  update,
}: {
  state: HistorySettings;
  disabled: boolean;
  failed: boolean;
  update: (action: HistoryAction) => Promise<void>;
}) {
  const { t } = useTranslation();
  const group = useId();
  const {
    revision,
    mode,
    enabled,
    time,
    directory,
    last,
    running,
    stage,
    legacySweep,
  } = state;
  const [draft, setDraft] = useState<Policy>();
  const [confirm, setConfirm] = useState<'delete' | 'configure'>();
  const policy = draft ?? state.policy;
  const legacy = legacySweep === 'on' || legacySweep === 'report';
  const expiring = policy && policy.retentionDays !== null;
  const valid =
    policy &&
    (policy.conversations || policy.attachments) &&
    validDays(policy.conversationDays, 0) &&
    validDays(policy.attachmentDays, 1) &&
    (policy.retentionDays === null || validDays(policy.retentionDays, 1));
  const locked = disabled || !!draft;
  const missing = mode === 'archive' && !directory;
  const deleting = confirm === 'delete' || mode === 'delete';
  const title = deleting ? 'delete' : expiring ? 'expire' : 'adopt';

  function configure(confirmed = false) {
    if (!policy || !valid) return;
    if (!confirmed && (legacy || expiring || mode === 'delete')) {
      setConfirm('configure');
      return;
    }
    void update({
      action: 'configure',
      revision,
      policy,
      ...(confirmed ? { confirmed: true as const } : {}),
    });
    setDraft(undefined);
  }

  return (
    <SettingSection title={t('settings.history.title')} bare>
      <div className="text-fg-default border-edge-default space-y-3 rounded-lg border p-3 text-sm">
        <fieldset disabled={disabled} className="space-y-2">
          <legend className="text-fg-muted mb-2 text-xs">
            {t('settings.history.scope')}
          </legend>
          {policy && (
            <>
              {(['conversations', 'attachments'] as const).map((item) => {
                if (
                  item === 'attachments' &&
                  state.attachmentsAvailable === false
                )
                  return null;
                const days =
                  item === 'conversations'
                    ? 'conversationDays'
                    : 'attachmentDays';
                return (
                  <div
                    key={item}
                    className="flex flex-wrap items-center justify-between gap-2"
                  >
                    <label className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={policy[item]}
                        onChange={(e) =>
                          setDraft({ ...policy, [item]: e.target.checked })
                        }
                      />
                      {t(`settings.history.${item}`)}
                    </label>
                    <Days
                      label={t(`settings.history.${days}`)}
                      value={policy[days]}
                      min={item === 'conversations' ? 0 : 1}
                      onChange={(value) =>
                        setDraft({ ...policy, [days]: value })
                      }
                    />
                  </div>
                );
              })}
              {!policy.conversations && !policy.attachments && (
                <p className="text-danger text-xs">
                  {t('settings.history.select')}
                </p>
              )}
              {legacy && (
                <p className="text-warning text-xs">
                  {t('settings.history.legacy', { mode: legacySweep })}
                </p>
              )}
            </>
          )}
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name={group}
              checked={mode === 'archive' && !expiring}
              disabled={!!draft && mode === 'delete'}
              onChange={() => {
                if (policy && draft)
                  setDraft({ ...policy, retentionDays: null });
                else void update({ action: 'archive', revision });
              }}
            />
            {t('settings.history.archive')}
          </label>
          {policy && mode === 'archive' && (
            <>
              <label className="flex items-center gap-2">
                <input
                  type="radio"
                  name={group}
                  checked={expiring}
                  onChange={() => setDraft({ ...policy, retentionDays: 30 })}
                />
                {t('settings.history.expire')}
              </label>
              {policy.retentionDays !== null && (
                <div className="space-y-1 pl-5">
                  <Days
                    label={t('settings.history.retentionDays')}
                    value={policy.retentionDays}
                    min={1}
                    onChange={(retentionDays) =>
                      setDraft({ ...policy, retentionDays })
                    }
                  />
                  <p className="text-warning text-xs">
                    {t('settings.history.expiryHint')}
                  </p>
                </div>
              )}
            </>
          )}
          {mode === 'archive' && (
            <div className="space-y-1 pl-5 text-xs">
              <p className="text-fg-muted break-all">
                {t('settings.history.directory')}:{' '}
                <code>{directory ?? t('settings.history.empty')}</code>
              </p>
              {!expiring && (
                <p className="text-warning">
                  {t('settings.history.directoryHint')}
                </p>
              )}
            </div>
          )}
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name={group}
              checked={mode === 'delete'}
              disabled={!!draft}
              onChange={() => setConfirm('delete')}
            />
            {t('settings.history.delete')}
          </label>
          <p className="text-fg-muted pl-5 text-xs">
            {mode === 'delete'
              ? t('settings.history.warning')
              : t('settings.history.privacy')}
          </p>
          {policy && (draft || legacy) && (
            <div className="flex justify-end gap-2">
              {draft && (
                <Button variant="ghost" onClick={() => setDraft(undefined)}>
                  {t('actions.cancel')}
                </Button>
              )}
              <Button disabled={!valid} onClick={() => configure()}>
                {legacy
                  ? t('settings.history.adopt')
                  : t('settings.history.apply')}
              </Button>
            </div>
          )}
        </fieldset>
        <div className="flex flex-wrap items-center gap-2">
          <Toggle
            label={t('settings.history.daily')}
            disabled={locked || (missing && !enabled)}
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
            disabled={locked}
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
          {policy && (
            <Button
              variant="outline"
              className="ml-auto"
              disabled={locked}
              onClick={() => void update({ action: 'scan', revision })}
            >
              {t('settings.history.scan')}
            </Button>
          )}
          <Button
            disabled={locked || missing}
            onClick={() => void update({ action: 'run', revision })}
          >
            {running
              ? t('settings.history.running')
              : t('settings.history.run')}
          </Button>
        </div>
        <div role="status" className="text-fg-muted text-xs">
          {running && stage && <p>{t(`settings.history.${stage}`)}…</p>}
          {last ? <Report last={last} /> : t('settings.history.never')}
        </div>
        {last?.failureReason && (
          <p role="alert" className="text-danger text-xs">
            {t(`settings.history.${last.failureReason}`)}
          </p>
        )}
        {failed && (
          <p role="alert" className="text-danger text-xs">
            {t('settings.history.error')}
          </p>
        )}
      </div>
      <Modal
        isOpen={!!confirm}
        title={t(`settings.history.${title}`)}
        description={[
          deleting &&
            t('settings.history.confirm', {
              items: [
                (!policy || policy.conversations) &&
                  t('settings.history.conversations'),
                policy?.attachments && t('settings.history.attachments'),
              ]
                .filter(Boolean)
                .join(' · '),
            }),
          !deleting &&
            expiring &&
            t('settings.history.confirmExpiry', {
              days: policy?.retentionDays,
            }),
          confirm === 'configure' &&
            legacy &&
            t('settings.history.legacy', { mode: legacySweep }),
        ]
          .filter(Boolean)
          .join(' ')}
        onClose={() => setConfirm(undefined)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirm(undefined)}>
              {t('actions.cancel')}
            </Button>
            <Button
              tone="danger"
              disabled={disabled}
              onClick={() => {
                setConfirm(undefined);
                if (confirm === 'delete')
                  void update({
                    action: 'delete',
                    confirmed: true,
                    revision,
                    ...(policy?.attachments
                      ? { attachments: true as const }
                      : {}),
                  });
                else configure(true);
              }}
            >
              {deleting
                ? t('settings.history.accept')
                : expiring
                  ? t('settings.history.acceptExpiry')
                  : t('settings.history.adopt')}
            </Button>
          </>
        }
      />
    </SettingSection>
  );
}
