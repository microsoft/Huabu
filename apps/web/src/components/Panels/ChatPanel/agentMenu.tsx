// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Shared building blocks for the agent picker dropdown used by
 * `AgentSelector`.
 *
 * This module owns the built-in Chat / Agent modes, one row per configured
 * external ACP profile, the inline "Add agent" entry, and the
 * `bindingsEqual` / `INTERNAL` helpers.
 */

import { Check, Plus } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { AgentIcon } from '@/components/Common/AgentIcon';
import { BuiltInAgentAvatar } from '@/components/Common/BuiltInAgentAvatar';
import {
  MENU_CHECK_CLASS,
  MENU_HINT_CLASS,
  MENU_ITEM_CLASS,
  MENU_LABEL_CLASS,
  MENU_SECTION_LABEL_CLASS,
  MENU_SEPARATOR_CLASS,
} from '@/components/Common/menuStyles';
import { useSettingsUiStore } from '@/store/settingsUiStore';
import { readAgentIcon } from '@/utils/agentIcon';

import { Button } from '../../Common/Button';
import { cn } from '../../Common/cn';

import type { AgentBinding, AgentMode, AgentProfileView } from '@huabu/shared';
import type { ReactNode } from 'react';

/** A picked (mode, binding) pair emitted by either agent menu. */
export interface AgentChoice {
  mode: AgentMode;
  binding: AgentBinding;
}

/**
 * The surface of an Agent menu. Every size in it is a multiple of 4px: its
 * 16px radius is the 8px of a row plus the 8px of padding between them, so a
 * row's hover and selected fill sits concentric with the panel's corner.
 */
export const AGENT_MENU_SURFACE_CLASS = 'rounded-2xl p-2';

/** A row of an Agent menu: 28px high, 8px radius. */
export const AGENT_MENU_ROW_CLASS = 'rounded-lg';

/** A section label of an Agent menu: a 24px box, 16px line, 4px padding. */
export const AGENT_MENU_LABEL_CLASS = 'leading-4';

/** The built-in (Huabu) agent binding. */
export const INTERNAL_BINDING: AgentBinding = { kind: 'internal' };

export function bindingsEqual(a: AgentBinding, b: AgentBinding): boolean {
  if (a.kind === 'internal' && b.kind === 'internal') return true;
  if (a.kind === 'external' && b.kind === 'external') {
    return a.profileId === b.profileId;
  }
  return false;
}

interface AgentMenuRowProps {
  icon?: ReactNode;
  label: string;
  hint?: string;
  current?: boolean;
  disabled?: boolean;
  /** Tooltip on the row — typically only set for the current row. */
  title?: string;
  onClick: () => void;
}

/** One option row in the agent dropdown. */
export function AgentMenuRow({
  icon,
  label,
  hint,
  current,
  disabled,
  title,
  onClick,
}: AgentMenuRowProps) {
  return (
    <Button
      variant="ghost"
      tone="neutral"
      size="sm"
      role="menuitem"
      disabled={disabled}
      onClick={onClick}
      title={title}
      tooltipWrapperClassName="block w-full"
      className={cn(
        MENU_ITEM_CLASS,
        AGENT_MENU_ROW_CLASS,
        current && 'bg-info-bg',
      )}
    >
      {icon ? <span className="shrink-0">{icon}</span> : null}
      <span className={cn(MENU_LABEL_CLASS, 'truncate')}>{label}</span>
      {hint && <span className={MENU_HINT_CLASS}>{hint}</span>}
      {current && (
        <span className={MENU_CHECK_CLASS}>
          <Check aria-hidden />
        </span>
      )}
    </Button>
  );
}

interface AgentMenuOptionsProps {
  /** Subordinate section label shown above the rows; none when omitted. */
  heading?: string;
  currentBinding: AgentBinding;
  currentMode: AgentMode;
  profiles: AgentProfileView[];
  builtInModes?: readonly AgentMode[];
  /** Grey out every row (e.g. mid-stream) without closing the menu. */
  busy?: boolean;
  /** Tooltip applied to whichever row matches the current binding. */
  currentRowTitle?: string;
  onSelect: (choice: AgentChoice) => void;
  /** When provided, the first row sends to the Space Assistant instead of one Agent. */
  spaceAssistant?: { selected: boolean; onSelect: () => void };
  /** When provided, renders the inline "Add agent" row that calls this. */
  onAddAgent?: () => void;
}

/**
 * The dropdown body shared by both menus: heading, the two built-in
 * modes, the configured external profiles, and an optional "Add agent"
 * row. Pure presentation — the caller owns the surrounding `Popover`.
 */
export function AgentMenuOptions({
  heading,
  currentBinding,
  currentMode,
  profiles,
  builtInModes,
  busy,
  currentRowTitle,
  onSelect,
  spaceAssistant,
  onAddAgent,
}: AgentMenuOptionsProps) {
  const { t } = useTranslation();
  const modeItems: { mode: AgentMode; label: string; icon: ReactNode }[] = [
    {
      mode: 'ask',
      label: t('chat.modeChat'),
      icon: <BuiltInAgentAvatar mode="ask" size={16} />,
    },
    {
      mode: 'operate',
      label: t('chat.modeAgent'),
      icon: <BuiltInAgentAvatar mode="operate" size={16} />,
    },
  ];

  return (
    <>
      {heading ? (
        <div
          role="presentation"
          className={cn(MENU_SECTION_LABEL_CLASS, AGENT_MENU_LABEL_CLASS)}
        >
          {heading}
        </div>
      ) : null}
      {spaceAssistant ? (
        <>
          <AgentMenuRow
            label={t('spaceAssistant.name')}
            hint={
              spaceAssistant.selected ? undefined : t('spaceAssistant.hint')
            }
            current={spaceAssistant.selected}
            disabled={busy}
            onClick={spaceAssistant.onSelect}
          />
          <div role="separator" className={cn(MENU_SEPARATOR_CLASS, 'my-1')} />
        </>
      ) : null}
      {modeItems
        .filter((m) => !builtInModes || builtInModes.includes(m.mode))
        .map((m) => {
          const isCurrent =
            currentBinding.kind === 'internal' && currentMode === m.mode;
          return (
            <AgentMenuRow
              key={`mode:${m.mode}`}
              icon={m.icon}
              label={m.label}
              hint={t('settings.builtInPi')}
              current={isCurrent}
              disabled={busy}
              title={isCurrent ? currentRowTitle : undefined}
              onClick={() =>
                onSelect({ mode: m.mode, binding: INTERNAL_BINDING })
              }
            />
          );
        })}
      {profiles.length > 0 && (
        <div className="mt-2 first:mt-0">
          <div
            role="presentation"
            className={cn(MENU_SECTION_LABEL_CLASS, AGENT_MENU_LABEL_CLASS)}
          >
            {t('chat.externalAgents')}
          </div>
          {profiles.map((profile) => {
            const binding: AgentBinding = {
              kind: 'external',
              alias: profile.alias,
              profileId: profile.id,
            };
            const isCurrent = bindingsEqual(currentBinding, binding);
            const icon = readAgentIcon(profile);
            return (
              <AgentMenuRow
                key={`profile:${profile.id}`}
                icon={
                  <AgentIcon
                    shape={icon.shape}
                    color={icon.color}
                    size={16}
                    withFace
                  />
                }
                label={profile.alias}
                current={isCurrent}
                disabled={busy}
                // A long alias is cut to the row, so the row carries it whole,
                // after the current-row note when it has one.
                title={
                  isCurrent && currentRowTitle
                    ? `${profile.alias} — ${currentRowTitle}`
                    : profile.alias
                }
                onClick={() => onSelect({ mode: currentMode, binding })}
              />
            );
          })}
        </div>
      )}
      {onAddAgent && (
        <>
          <div role="separator" className={MENU_SEPARATOR_CLASS} />
          <Button
            variant="ghost"
            tone="neutral"
            size="sm"
            onClick={onAddAgent}
            className={cn(MENU_ITEM_CLASS, AGENT_MENU_ROW_CLASS)}
          >
            <Plus size={14} />
            <span className={MENU_LABEL_CLASS}>{t('chat.addAgent')}</span>
          </Button>
        </>
      )}
    </>
  );
}

/**
 * "Add agent" now deep-links into the unified External Agents Settings
 * tab instead of opening an inline editor, so template and custom
 * Profiles are created in one place. The `editor` slot is kept in the
 * return shape (always `null`) so existing call sites can render it
 * without any changes.
 */
export function useAddAgentEditor(
  _onRefreshProfiles?: () => void | Promise<void>,
): { openEditor: () => void; editor: ReactNode } {
  const openSettings = useSettingsUiStore((s) => s.open);
  return { openEditor: () => openSettings('agent'), editor: null };
}
