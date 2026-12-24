// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  UserRound,
} from 'lucide-react';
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
import {
  MENU_CHECK_CLASS,
  MENU_GROUP_CLASS,
} from '@/components/Common/menuStyles';
import { SpaceAssistantIcon } from '@/components/Common/SpaceAssistantIcon';
import { SpaceAssistantMenuItem } from '@/components/Common/SpaceAssistantMenuItem';
import {
  AGENT_MENU_ROW_CLASS,
  AGENT_MENU_SURFACE_CLASS,
  AgentMenuOptions,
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

export interface InkAgentOtherSpaceConversationOption extends InkAgentConversationOption {
  canvasId: string;
  spaceTitle: string;
}

export interface InkAgentDestinationPickerProps {
  binding: AgentBinding | null;
  mode: AgentMode;
  profiles: AgentProfileView[];
  conversations: InkAgentConversationOption[];
  selectedNodeId?: string;
  otherSpaceConversations?: InkAgentOtherSpaceConversationOption[];
  selectedOtherSpaceKey?: string;
  hasOtherSpaces?: boolean;
  otherSpacesExpanded?: boolean;
  otherSpacesLoading?: boolean;
  hideNewConversation?: boolean;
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
  /** Offer the Space Assistant as a destination, above the conversations. */
  spaceAssistant?: { selected: boolean; onSelect: () => void };
  onNewConversation: (choice: AgentChoice) => void;
  onContinueConversation: (nodeId: string) => void;
  onToggleOtherSpaces?: () => void;
  onContinueOtherSpaceConversation?: (canvasId: string, nodeId: string) => void;
  onRefreshProfiles: () => void | Promise<void>;
}

// The shared menu requires a binding; an empty Profile ID matches no choice.
const NO_CURRENT_BINDING: AgentBinding = {
  kind: 'external',
  profileId: '',
  alias: '',
};

export function InkAgentDestinationPicker({
  binding: bindingProp,
  mode,
  profiles,
  conversations,
  selectedNodeId: selectedNodeIdProp,
  otherSpaceConversations = [],
  selectedOtherSpaceKey: selectedOtherSpaceKeyProp,
  hasOtherSpaces = false,
  otherSpacesExpanded = false,
  otherSpacesLoading = false,
  hideNewConversation = false,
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
  spaceAssistant,
  onNewConversation,
  onContinueConversation,
  onToggleOtherSpaces,
  onContinueOtherSpaceConversation,
  onRefreshProfiles,
}: InkAgentDestinationPickerProps) {
  const { t } = useTranslation();
  const id = useId();
  const [open, setOpen] = useState(false);
  const assistantSelected = spaceAssistant?.selected === true;
  // One current destination: with the assistant chosen, no conversation or
  // Agent is, whatever the caller still holds as the last one used.
  const selectedNodeId = assistantSelected ? undefined : selectedNodeIdProp;
  const selectedOtherSpaceKey = assistantSelected
    ? undefined
    : selectedOtherSpaceKeyProp;
  const binding = assistantSelected ? null : bindingProp;
  const continuing =
    !assistantSelected &&
    (selectedNodeId !== undefined || selectedOtherSpaceKey !== undefined);
  const canContinue = conversations.length > 0 || hasOtherSpaces;
  const showTabs = canContinue && !hideNewConversation;
  // Continuing is the common case, so the menu opens there. It opens on New
  // only when that is what is chosen now, or when there is nothing to continue.
  const [tab, setTab] = useState<'continue' | 'new'>('continue');
  // A menu opened with a pointer still takes focus into it for assistive
  // technology, but shows no focus ring until the keyboard is used.
  const [quiet, setQuiet] = useState(false);
  const activeTab = hideNewConversation
    ? 'continue'
    : canContinue
      ? tab
      : 'new';
  const selectedLocal = conversations.find(
    (conversation) => conversation.nodeId === selectedNodeId,
  );
  const selectedOther = otherSpaceConversations.find(
    (conversation) =>
      `${conversation.canvasId}:${conversation.nodeId}` ===
      selectedOtherSpaceKey,
  );
  const selected = selectedLocal ?? selectedOther;
  const currentBinding = continuing ? (selected?.binding ?? binding) : binding;
  const agent =
    currentBinding && !assistantSelected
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
  const label = assistantSelected
    ? t('spaceAssistant.name')
    : continuing
      ? selectedOther
        ? `${selectedOther.title} · ${selectedOther.spaceTitle}`
        : (selected?.title ??
          t('toolbar.inkAgentPicker.unavailableConversation'))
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
  const accessibleLabel = assistantSelected
    ? label
    : unresolved
      ? label
      : continuing
        ? t('toolbar.inkAgentPicker.continueDestinationLabel', {
            title: label,
            agent: agentName,
          })
        : agent
          ? t('toolbar.inkAgentPicker.newDestinationLabel', {
              agent: agentName,
            })
          : t('toolbar.inkAgentPicker.chooseAgent');

  function handleOpenChange(next: boolean) {
    if (next && disabled) return;
    if (next) {
      setTab(!continuing && binding && showTabs ? 'new' : 'continue');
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
            {assistantSelected ? (
              <span className="shrink-0" aria-hidden>
                <SpaceAssistantIcon />
              </span>
            ) : (
              <span className="shrink-0" aria-hidden>
                {agent ? (
                  <AgentAvatarMark agent={agent} size={16} detail="full" />
                ) : (
                  <UserRound size={16} />
                )}
              </span>
            )}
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
          className="[&[data-quiet]_*:focus-visible]:ring-0 [&[data-quiet]_[role=menuitem]:not([aria-current]):focus-visible]:bg-transparent"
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
          {spaceAssistant && (
            <SpaceAssistantMenuItem
              selected={assistantSelected}
              disabled={disabled}
              onSelect={() => {
                spaceAssistant.onSelect();
                handleOpenChange(false);
              }}
            />
          )}
          {showTabs && (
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
                        {fullName}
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
          {activeTab === 'continue' &&
            hasOtherSpaces &&
            onToggleOtherSpaces && (
              <>
                <div
                  role="group"
                  aria-labelledby={`${id}-other-spaces`}
                  // Set apart by space, not by a rule: the toggle's own look marks the group.
                  className={cn(
                    MENU_GROUP_CLASS,
                    conversations.length > 0 && 'mt-2',
                  )}
                >
                  <Button
                    id={`${id}-other-spaces`}
                    variant="ghost"
                    size="sm"
                    data-testid="comment-destination-other-spaces-toggle"
                    aria-expanded={otherSpacesExpanded}
                    className="text-fg-muted flex w-full items-center justify-start gap-1.5 px-2.5 py-1.5 text-xs"
                    onClick={() => onToggleOtherSpaces()}
                  >
                    {otherSpacesExpanded ? (
                      <ChevronDown size={14} aria-hidden />
                    ) : (
                      <ChevronRight size={14} aria-hidden />
                    )}
                    <span className="min-w-0 flex-1 truncate text-left">
                      {t('toolbar.inkAgentPicker.otherSpaceConversations')}
                      {otherSpaceConversations.length > 0
                        ? ` (${otherSpaceConversations.length})`
                        : ''}
                    </span>
                  </Button>
                  {otherSpacesExpanded &&
                    (otherSpacesLoading &&
                    otherSpaceConversations.length === 0 ? (
                      <p
                        role="status"
                        className="text-fg-muted px-3 py-2 text-xs"
                      >
                        {t('messages.commentDestinationLoading')}
                      </p>
                    ) : otherSpaceConversations.length === 0 ? (
                      <p
                        role="status"
                        className="text-fg-muted px-3 py-2 text-xs"
                      >
                        {t('messages.commentNoDestinations')}
                      </p>
                    ) : (
                      otherSpaceConversations.map((conversation) => {
                        const key = `${conversation.canvasId}:${conversation.nodeId}`;
                        const isSelected = selectedOtherSpaceKey === key;
                        const identity = resolveQuestionAgentPresentation({
                          binding: conversation.binding,
                          profiles,
                          agentMode: conversation.mode,
                          fallbackIcon: conversation.fallbackIcon,
                        });
                        const name =
                          identity.kind === 'external'
                            ? identity.alias
                            : t(
                                identity.mode === 'operate'
                                  ? 'chat.modeAgent'
                                  : 'chat.modeChat',
                              );
                        return (
                          <DropdownMenuItem
                            key={key}
                            icon={
                              <AgentAvatarMark
                                agent={identity}
                                size={16}
                                detail="full"
                              />
                            }
                            disabled={disabled || !!conversation.disabledReason}
                            aria-current={isSelected ? true : undefined}
                            className={cn(
                              AGENT_MENU_ROW_CLASS,
                              'h-auto py-2',
                              isSelected && 'bg-info-bg',
                            )}
                            trailing={
                              isSelected ? (
                                <span className={MENU_CHECK_CLASS}>
                                  <Check aria-hidden />
                                </span>
                              ) : undefined
                            }
                            onClick={() => {
                              if (disabled || conversation.disabledReason)
                                return;
                              onContinueOtherSpaceConversation?.(
                                conversation.canvasId,
                                conversation.nodeId,
                              );
                              handleOpenChange(false);
                            }}
                          >
                            <span className="block truncate">
                              {conversation.title}
                            </span>
                            <span className="text-fg-muted block truncate text-xs">
                              {conversation.spaceTitle} · {name}
                            </span>
                            {conversation.disabledReason && (
                              <span className="text-fg-muted block text-xs whitespace-normal">
                                {conversation.disabledReason.message}
                              </span>
                            )}
                          </DropdownMenuItem>
                        );
                      })
                    ))}
                </div>
              </>
            )}
          {activeTab === 'new' && !hideNewConversation && (
            <div
              role="group"
              aria-label={t('toolbar.inkAgentPicker.newConversation')}
              className="[&_[role=menuitem]>span:nth-child(2)]:min-w-0 [&_[role=menuitem]>span:nth-child(2)]:shrink [&_[role=menuitem]>span:nth-child(2)]:truncate"
            >
              <AgentMenuOptions
                // The tab names the group when there are tabs.
                heading={
                  !showTabs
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
