// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { AlertCircle, Check, ChevronDown, UserRound } from 'lucide-react';
import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { AgentAvatarMark } from '@/components/Common/AgentAvatarMark';
import { Button } from '@/components/Common/Button';
import { cn } from '@/components/Common/cn';
import {
  DropdownMenu,
  DropdownMenuItem,
} from '@/components/Common/DropdownMenu';
import { FLOATING_CHROME_PROPS } from '@/components/Common/floatingChrome';
import { MENU_CHECK_CLASS } from '@/components/Common/menuStyles';
import {
  AGENT_MENU_ROW_CLASS,
  AGENT_MENU_SURFACE_CLASS,
  AgentMenuOptions,
  shortAgentAlias,
  type AgentChoice,
} from '@/components/Panels/ChatPanel/agentMenu';
import { resolveQuestionAgentPresentation } from '@/utils/questionAgentPresentation';

import type { TooltipPlacement } from '@/components/Common/Tooltip';
import type {
  AgentBinding,
  AgentIcon,
  AgentMode,
  AgentProfileView,
} from '@huabu/shared';

export interface InkAgentDestinationIssue {
  kind: 'busy' | 'unavailable';
  message: string;
}

export interface InkAgentConversationOption {
  nodeId: string;
  title: string;
  binding: AgentBinding;
  mode: AgentMode;
  fallbackIcon?: AgentIcon;
  disabledReason?: InkAgentDestinationIssue;
}

export interface InkAgentDestinationPickerProps {
  binding: AgentBinding | null;
  mode: AgentMode;
  profiles: AgentProfileView[];
  conversations: InkAgentConversationOption[];
  selectedNodeId?: string;
  unresolved?: boolean;
  loading?: boolean;
  disabled?: boolean;
  builtInModes?: readonly AgentMode[];
  menuLabel?: string;
  unavailableReason?: InkAgentDestinationIssue;
  /** Where the trigger's tooltip goes; below keeps it off an input above. */
  tooltipPlacement?: TooltipPlacement;
  /**
   * Where the menu opens from the trigger. The default hangs it from the
   * trigger's right edge, 15px down, for a trigger inside a toolbar; a trigger
   * inside a form sets its own edge, offset and width.
   */
  menuAlign?: 'bottom-left' | 'bottom-right';
  menuOffset?: { x: number; y: number };
  menuClassName?: string;
  onNewConversation: (choice: AgentChoice) => void;
  onContinueConversation: (nodeId: string) => void;
  onRefreshProfiles: () => void | Promise<void>;
}

// The shared menu requires a binding; an empty Profile ID matches no choice.
const NO_CURRENT_BINDING: AgentBinding = {
  kind: 'external',
  profileId: '',
  alias: '',
};

export function InkAgentDestinationPicker({
  binding,
  mode,
  profiles,
  conversations,
  selectedNodeId,
  unresolved = false,
  loading = false,
  disabled = false,
  builtInModes = ['operate'],
  menuLabel,
  unavailableReason,
  tooltipPlacement,
  menuAlign = 'bottom-right',
  menuOffset = { x: 0, y: 15 },
  menuClassName = 'w-80 max-w-[calc(100vw-24px)]',
  onNewConversation,
  onContinueConversation,
  onRefreshProfiles,
}: InkAgentDestinationPickerProps) {
  const { t } = useTranslation();
  const id = useId();
  const [open, setOpen] = useState(false);
  const continuing = selectedNodeId !== undefined;
  // Continuing is the common case, so the menu opens there. It opens on New
  // only when that is what is chosen now, or when there is nothing to continue.
  const [tab, setTab] = useState<'continue' | 'new'>('continue');
  // A menu opened with a pointer still takes focus into it for assistive
  // technology, but shows no focus ring until the keyboard is used.
  const [quiet, setQuiet] = useState(false);
  const activeTab = conversations.length > 0 ? tab : 'new';
  const selected = conversations.find(
    (conversation) => conversation.nodeId === selectedNodeId,
  );
  const currentBinding = continuing ? (selected?.binding ?? binding) : binding;
  const agent = currentBinding
    ? resolveQuestionAgentPresentation({
        binding: currentBinding,
        profiles,
        agentMode: selected?.mode ?? mode,
        fallbackIcon: selected?.fallbackIcon,
      })
    : null;
  const agentName = agent
    ? agent.kind === 'external'
      ? agent.alias
      : t(agent.mode === 'operate' ? 'chat.modeAgent' : 'chat.modeChat')
    : '';
  const label = continuing
    ? (selected?.title ?? t('toolbar.inkAgentPicker.unavailableConversation'))
    : unresolved
      ? t(
          loading
            ? 'toolbar.inkAgentPicker.loadingConversation'
            : 'toolbar.inkAgentPicker.chooseConversation',
        )
      : agentName
        ? `${t('toolbar.inkAgentPicker.new')} · ${agentName}`
        : t('toolbar.inkAgentPicker.chooseAgent');
  const reason =
    unavailableReason ??
    selected?.disabledReason ??
    (continuing && !selected
      ? {
          kind: 'unavailable' as const,
          message: t('toolbar.inkAgentPicker.unavailableConversation'),
        }
      : undefined);
  const accessibleLabel = unresolved
    ? label
    : continuing
      ? t('toolbar.inkAgentPicker.continueDestinationLabel', {
          title: label,
          agent: agentName,
        })
      : agent
        ? t('toolbar.inkAgentPicker.newDestinationLabel', { agent: agentName })
        : t('toolbar.inkAgentPicker.chooseAgent');

  function handleOpenChange(next: boolean) {
    if (next && disabled) return;
    if (next) {
      setTab(
        !continuing && binding && conversations.length > 0 ? 'new' : 'continue',
      );
    }
    setOpen(next);
    if (next && !open) void onRefreshProfiles();
  }

  return (
    <div
      {...FLOATING_CHROME_PROPS}
      role="presentation"
      className="min-w-0 shrink-0"
      onPointerDown={(event) => event.stopPropagation()}
      onMouseDown={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      {/* Coordinate positioning clamps vertically even when neither side fits. */}
      <DropdownMenu
        aria-label={menuLabel ?? t('toolbar.inkAgentPicker.menuLabel')}
        align={menuAlign}
        offset={menuOffset}
        open={open}
        onOpenChange={handleOpenChange}
        className={cn(AGENT_MENU_SURFACE_CLASS, menuClassName)}
        trigger={
          <Button
            variant="ghost"
            size="sm"
            disabled={disabled}
            aria-haspopup="menu"
            aria-label={accessibleLabel}
            aria-describedby={reason ? `${id}-reason` : undefined}
            data-popover-dismiss-ignore=""
            title={t('toolbar.inkAgentPicker.chooseSession')}
            tooltipPlacement={tooltipPlacement}
            className="ink-agent-destination-trigger max-w-[min(15rem,45vw)] min-w-0"
            onPointerDown={(event) => {
              event.stopPropagation();
              setQuiet(true);
            }}
            onKeyDown={() => setQuiet(false)}
          >
            <span className="shrink-0" aria-hidden>
              {agent ? (
                <AgentAvatarMark agent={agent} size={16} detail="full" />
              ) : (
                <UserRound size={16} />
              )}
            </span>
            <span className="min-w-0 truncate">{label}</span>
            {reason?.kind === 'unavailable' && (
              <AlertCircle size={12} className="text-warning-fg" aria-hidden />
            )}
            <ChevronDown size={12} aria-hidden />
          </Button>
        }
      >
        <div
          role="presentation"
          data-quiet={quiet ? '' : undefined}
          className="[&[data-quiet]_*:focus-visible]:ring-0 [&[data-quiet]_[role=menuitem]:focus-visible]:bg-transparent"
          onKeyDown={() => setQuiet(false)}
        >
          {reason && (
            <p
              role="status"
              className={cn(
                'px-3 py-2 text-xs',
                reason.kind === 'busy' ? 'text-fg-muted' : 'text-warning-fg',
              )}
            >
              {reason.message}
            </p>
          )}
          {conversations.length > 0 && (
            <div
              role="group"
              aria-label={t('toolbar.inkAgentPicker.menuLabel')}
              className="bg-hover mb-1 flex gap-1 rounded-xl p-1"
            >
              {(['continue', 'new'] as const).map((value) => (
                <Button
                  key={value}
                  variant="ghost"
                  tone="neutral"
                  size="sm"
                  role="menuitemradio"
                  aria-checked={activeTab === value}
                  tabIndex={-1}
                  className={cn(
                    'focus-visible:ring-info flex-1 justify-center rounded-lg px-2 py-1 text-xs font-normal whitespace-nowrap focus-visible:ring-1 focus-visible:outline-none focus-visible:ring-inset',
                    activeTab === value
                      ? 'bg-surface text-fg-default enabled:hover:bg-surface'
                      : 'text-fg-muted',
                  )}
                  onClick={() => setTab(value)}
                >
                  {t(
                    value === 'continue'
                      ? 'toolbar.inkAgentPicker.continueTab'
                      : 'toolbar.inkAgentPicker.newTab',
                  )}
                </Button>
              ))}
            </div>
          )}
          {activeTab === 'continue' &&
            conversations.map((conversation) => {
              const identity = resolveQuestionAgentPresentation({
                binding: conversation.binding,
                profiles,
                agentMode: conversation.mode,
                fallbackIcon: conversation.fallbackIcon,
              });
              const fullName =
                identity.kind === 'external'
                  ? identity.alias
                  : t(
                      identity.mode === 'operate'
                        ? 'chat.modeAgent'
                        : 'chat.modeChat',
                    );
              const isSelected = selectedNodeId === conversation.nodeId;
              return (
                <DropdownMenuItem
                  key={conversation.nodeId}
                  icon={
                    <AgentAvatarMark agent={identity} size={16} detail="full" />
                  }
                  disabled={disabled || !!conversation.disabledReason}
                  aria-current={isSelected ? true : undefined}
                  title={fullName}
                  className={cn(
                    AGENT_MENU_ROW_CLASS,
                    isSelected && 'bg-info-bg',
                  )}
                  trailing={
                    <>
                      <span className="text-fg-muted ml-2 max-w-[40%] shrink-0 truncate text-xs">
                        {shortAgentAlias(fullName)}
                      </span>
                      {isSelected && (
                        <span className={MENU_CHECK_CLASS}>
                          <Check aria-hidden />
                        </span>
                      )}
                    </>
                  }
                  onClick={() => {
                    if (disabled || conversation.disabledReason) return;
                    onContinueConversation(conversation.nodeId);
                    handleOpenChange(false);
                  }}
                >
                  <span className="block truncate">{conversation.title}</span>
                  {conversation.disabledReason && (
                    <span className="text-fg-muted block text-xs whitespace-normal">
                      {conversation.disabledReason.message}
                    </span>
                  )}
                </DropdownMenuItem>
              );
            })}
          {activeTab === 'new' && (
            <div
              role="group"
              aria-label={t('toolbar.inkAgentPicker.newConversation')}
              className="[&_[role=menuitem]>span:nth-child(2)]:min-w-0 [&_[role=menuitem]>span:nth-child(2)]:shrink [&_[role=menuitem]>span:nth-child(2)]:truncate"
            >
              <AgentMenuOptions
                // The tab names the group when there are tabs.
                heading={
                  conversations.length === 0
                    ? t('toolbar.inkAgentPicker.newConversation')
                    : undefined
                }
                currentBinding={
                  continuing
                    ? NO_CURRENT_BINDING
                    : (binding ?? NO_CURRENT_BINDING)
                }
                currentMode={mode}
                profiles={profiles}
                builtInModes={builtInModes}
                compactAliases
                busy={disabled}
                onSelect={(choice) => {
                  if (disabled) return;
                  onNewConversation(choice);
                  handleOpenChange(false);
                }}
              />
            </div>
          )}
        </div>
      </DropdownMenu>
      {reason && (
        <span id={`${id}-reason`} className="sr-only">
          {reason.message}
        </span>
      )}
    </div>
  );
}
