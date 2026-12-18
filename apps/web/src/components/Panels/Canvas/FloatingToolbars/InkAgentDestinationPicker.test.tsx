// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { createInstance } from 'i18next';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { Popover } from '@/components/Common/Popover';
import en from '@/i18n/resources/en/common.json';
import zh from '@/i18n/resources/zh-CN/common.json';

import {
  InkAgentDestinationPicker,
  type InkAgentConversationOption,
  type InkAgentDestinationPickerProps,
} from './InkAgentDestinationPicker';

import type { AgentAvatarMarkProps } from '@/components/Common/AgentAvatarMark';
import type { AgentBinding, AgentProfileView } from '@huabu/shared';

vi.mock('@/components/Common/AgentAvatarMark', () => ({
  AgentAvatarMark: ({ agent }: AgentAvatarMarkProps) => (
    <span data-avatar={JSON.stringify(agent)} />
  ),
}));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const i18n = createInstance();
const ancestorPointer = vi.fn();
const ancestorClick = vi.fn();
const binding: AgentBinding = {
  kind: 'external',
  profileId: 'reviewer',
  alias: 'Old alias',
};
const profiles: AgentProfileView[] = [
  {
    id: 'reviewer',
    alias: 'Reviewer',
    agentletId: 'machine-a',
    workingDirPath: '/work/reviewer',
    launch: { kind: 'acp-command', command: 'copilot --acp' },
  },
];
const conversations: InkAgentConversationOption[] = [
  { nodeId: 'first', title: 'First review', binding, mode: 'ask' },
  {
    nodeId: 'busy',
    title: 'Busy review',
    binding,
    mode: 'ask',
    disabledReason: { kind: 'busy', message: 'Running' },
  },
  { nodeId: 'second', title: 'Second review', binding, mode: 'operate' },
];

let root: Root | undefined;
let container: HTMLDivElement | undefined;
let props: InkAgentDestinationPickerProps;

beforeAll(async () => {
  await i18n.init({
    lng: 'en',
    resources: { en: { translation: en }, 'zh-CN': { translation: zh } },
    interpolation: { escapeValue: false },
  });
});

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  await i18n.changeLanguage('en');
});

async function render(
  overrides: Partial<InkAgentDestinationPickerProps> = {},
  insidePopover = false,
) {
  if (!root) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    props = {
      binding,
      mode: 'operate',
      profiles,
      conversations,
      onNewConversation: vi.fn(),
      onContinueConversation: vi.fn(),
      onRefreshProfiles: vi.fn(),
    };
  }
  props = { ...props, ...overrides };
  await act(async () => {
    const picker = (
      <div
        role="presentation"
        onPointerDown={ancestorPointer}
        onClick={ancestorClick}
      >
        <InkAgentDestinationPicker {...props} />
      </div>
    );
    root?.render(
      <I18nextProvider i18n={i18n}>
        {insidePopover ? (
          <Popover position={{ x: 100, y: 100 }} className="picker-test-parent">
            {picker}
          </Popover>
        ) : (
          picker
        )}
      </I18nextProvider>,
    );
  });
}

function trigger() {
  const button = document.querySelector<HTMLButtonElement>(
    '[aria-haspopup="menu"]',
  );
  if (!button) throw new Error('Missing picker trigger');
  return button;
}

function menu() {
  return document.querySelector<HTMLDivElement>('[role="menu"]');
}

function required<T>(value: T | null | undefined): T {
  if (value === null || value === undefined)
    throw new Error('Missing test element or fixture');
  return value;
}

function row(title: string) {
  const item = [
    ...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
  ].find((button) => button.textContent?.includes(title));
  if (!item) throw new Error(`Missing menu item: ${title}`);
  return item;
}

function newConversationRow(title: string) {
  const group = document.querySelector(
    '[role="group"][aria-label="New conversation"]',
  );
  const item = [
    ...required(group).querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
  ].find((button) => button.textContent?.startsWith(title));
  if (!item) throw new Error(`Missing new-conversation menu item: ${title}`);
  return item;
}

/** The Continue / New tab buttons, which are radio items of the menu. */
function tab(name: string) {
  const item = [
    ...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
  ].find((button) => button.textContent === name);
  if (!item) throw new Error(`Missing tab: ${name}`);
  return item;
}

async function openMenu() {
  await act(async () => {
    trigger().click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function key(target: Element | null, value: string) {
  await act(async () => {
    required(target).dispatchEvent(
      new KeyboardEvent('keydown', {
        key: value,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
}

describe('InkAgentDestinationPicker', () => {
  it('offers Operate and external Agents, but not built-in Chat', async () => {
    await render({ conversations: [] });
    await openMenu();
    const items = [...required(menu()).querySelectorAll('[role="menuitem"]')];
    expect(
      items.some((item) => item.textContent?.startsWith(en.chat.modeChat)),
    ).toBe(false);
    expect(newConversationRow(en.chat.modeAgent).disabled).toBe(false);
    expect(newConversationRow('Reviewer').disabled).toBe(false);
    await act(async () => newConversationRow(en.chat.modeAgent).click());
    expect(props.onNewConversation).toHaveBeenCalledWith({
      binding: { kind: 'internal' },
      mode: 'operate',
    });
  });

  it('renders external Agents as a subordinate label within the New tab', async () => {
    await render();
    await openMenu();
    // A chosen new Agent opens the menu on the New tab.
    expect(tab('New').getAttribute('aria-checked')).toBe('true');
    expect(tab('Continue').getAttribute('aria-checked')).toBe('false');
    const groups = required(menu()).querySelectorAll('[role="group"]');
    expect(groups).toHaveLength(2);
    const newGroup = required(groups[1]);
    // The tab names the group, so the group has no heading of its own.
    expect(newGroup.firstElementChild?.getAttribute('role')).toBe('menuitem');
    const externalHeading = [...newGroup.querySelectorAll('div')].find(
      (element) => element.textContent === en.chat.externalAgents,
    );
    expect(externalHeading?.classList.contains('text-fg-muted')).toBe(true);
    expect(externalHeading?.classList.contains('px-2')).toBe(true);
    expect(externalHeading?.classList.contains('uppercase')).toBe(false);
    expect(externalHeading?.classList.contains('font-normal')).toBe(true);
    expect(externalHeading?.classList.contains('text-xs')).toBe(true);
    expect(externalHeading?.parentElement?.classList.contains('mt-2')).toBe(
      true,
    );
    expect(newGroup.classList.contains('border-t')).toBe(false);
    expect(menu()?.querySelector('[role="separator"]')).toBeNull();
  });

  it('opens on Continue unless a new Agent is the current choice, and switches without closing', async () => {
    await render({ binding: null });
    await openMenu();
    expect(tab('Continue').getAttribute('aria-checked')).toBe('true');
    expect(row('First review').disabled).toBe(false);
    await act(async () => tab('New').click());
    expect(menu()).not.toBeNull();
    expect(tab('New').getAttribute('aria-checked')).toBe('true');
    expect(newConversationRow(en.chat.modeAgent).disabled).toBe(false);
    expect(menu()?.textContent).not.toContain('First review');
    await act(async () => tab('Continue').click());
    expect(row('First review').disabled).toBe(false);
    expect(props.onNewConversation).not.toHaveBeenCalled();
    expect(props.onContinueConversation).not.toHaveBeenCalled();
  });

  it('opens on Continue while a conversation is the current choice and marks it', async () => {
    await render({ selectedNodeId: 'first' });
    await openMenu();
    expect(tab('Continue').getAttribute('aria-checked')).toBe('true');
    expect(row('First review').classList.contains('bg-info-bg')).toBe(true);
    expect(row('First review').querySelector('svg')).not.toBeNull();
    expect(row('Second review').classList.contains('bg-info-bg')).toBe(false);
  });

  it('names external Agents by their full alias, parentheses included', async () => {
    const alias = 'Codex (192.168.0.106: darwin arm64)';
    await render({
      binding: null,
      conversations: [],
      profiles: [{ ...required(profiles[0]), alias }],
    });
    await openMenu();
    expect(newConversationRow(alias).textContent).toBe(alias);
  });

  it('shows unresolved conversation choice without implying a new conversation', async () => {
    await render({ binding: null, unresolved: true });
    expect(trigger().textContent).toBe('Choose conversation');
    await openMenu();
    expect(menu()?.querySelector('[role="menuitem"].text-info-fg')).toBeNull();
    expect(row('First review').disabled).toBe(false);
    await render({ loading: true });
    expect(trigger().textContent).toBe('Loading conversation…');
  });

  it('requires an explicit choice when no binding exists and refreshes only on opening', async () => {
    await render({ binding: null, conversations: [] });
    expect(trigger().textContent).toBe('Choose an Agent');
    expect(props.onRefreshProfiles).not.toHaveBeenCalled();
    expect(props.onNewConversation).not.toHaveBeenCalled();
    await openMenu();
    expect(props.onRefreshProfiles).toHaveBeenCalledOnce();
    expect(menu()?.textContent).not.toContain('No conversations to continue');
    expect(menu()?.textContent).not.toContain('Continue conversation');
    expect(menu()?.querySelector('[role="menuitem"].text-info-fg')).toBeNull();
    expect(menu()?.querySelectorAll('[role="group"]')).toHaveLength(1);
    await render({ profiles: [...profiles] });
    expect(props.onRefreshProfiles).toHaveBeenCalledOnce();
    await act(async () => trigger().click());
    expect(menu()).toBeNull();
    expect(trigger().getAttribute('aria-expanded')).toBe('false');
    await openMenu();
    expect(props.onRefreshProfiles).toHaveBeenCalledTimes(2);
    expect(props.onNewConversation).not.toHaveBeenCalled();
    expect(props.onContinueConversation).not.toHaveBeenCalled();
  });

  it('does not treat its trigger as an outside press before toggling closed', async () => {
    await render({ binding: null, conversations: [] });

    const activatePointer = async () => {
      await act(async () => {
        trigger().dispatchEvent(
          new PointerEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            pointerType: 'touch',
          }),
        );
        trigger().click();
      });
    };

    await activatePointer();
    expect(menu()).not.toBeNull();
    expect(trigger().getAttribute('aria-expanded')).toBe('true');

    await activatePointer();
    expect(menu()).toBeNull();
    expect(trigger().getAttribute('aria-expanded')).toBe('false');
    expect(trigger().hasAttribute('data-popover-dismiss-ignore')).toBe(true);
    expect(props.onRefreshProfiles).toHaveBeenCalledOnce();
  });

  it('reuses shared new-Agent choices and reports the choice without mutating controlled state', async () => {
    await render({ binding: null });
    await openMenu();
    await act(async () => tab('New').click());
    await act(async () => newConversationRow('Reviewer').click());
    expect(props.onNewConversation).toHaveBeenCalledExactlyOnceWith({
      mode: 'operate',
      binding: { kind: 'external', profileId: 'reviewer', alias: 'Reviewer' },
    });

    expect(props.onContinueConversation).not.toHaveBeenCalled();
    expect(menu()).toBeNull();
    expect(trigger().textContent).toBe('Choose an Agent');
    await render({ binding });
    expect(trigger().textContent).toBe('New · Reviewer');
  });

  it('retains an all-busy continuation tab and drops the tabs only after its last conversation is removed', async () => {
    await render({
      binding: null,
      conversations: [required(conversations[1])],
    });
    await openMenu();
    expect(menu()?.querySelectorAll('[role="menuitemradio"]')).toHaveLength(2);
    expect(row('Busy review').disabled).toBe(true);
    await render({ conversations: [] });
    expect(menu()?.querySelectorAll('[role="menuitemradio"]')).toHaveLength(0);
    expect(menu()?.querySelectorAll('[role="group"]')).toHaveLength(1);
    expect(menu()?.textContent).toContain('New conversation');
    expect(menu()?.textContent).not.toContain('Busy review');
    await render({ conversations });
    expect(menu()?.querySelectorAll('[role="menuitemradio"]')).toHaveLength(2);
  });

  it('distinguishes conversations sharing one Profile and retains the selected title and Agent identity', async () => {
    await render({ selectedNodeId: 'first' });
    expect(trigger().textContent).toBe('First review');
    expect(trigger().getAttribute('aria-label')).toContain('Reviewer');
    await openMenu();
    expect(row('First review').textContent).toContain('Reviewer');
    expect(row('Second review').textContent).toContain('Reviewer');
    expect(row('First review').getAttribute('aria-current')).toBe('true');
    await act(async () => row('Second review').click());
    expect(props.onContinueConversation).toHaveBeenCalledExactlyOnceWith(
      'second',
    );
    expect(props.onNewConversation).not.toHaveBeenCalled();
    expect(trigger().textContent).toBe('First review');
    await render({ selectedNodeId: 'second' });
    expect(trigger().textContent).toBe('Second review');
  });

  it('keeps unavailable conversations visible, explains their status, and responds to availability changes', async () => {
    await render({ selectedNodeId: 'busy' });
    expect(trigger().textContent).toBe('Busy review');
    expect(trigger().disabled).toBe(false);
    expect(trigger().querySelector('.text-warning-fg')).toBeNull();
    expect(
      document.getElementById(
        required(trigger().getAttribute('aria-describedby')),
      )?.textContent,
    ).toBe('Running');
    await openMenu();
    expect(menu()?.querySelector('[role="status"]')?.className).toContain(
      'text-fg-muted',
    );
    expect(row('Busy review').disabled).toBe(true);
    expect(row('Busy review').textContent).toContain('Running');
    await act(async () => tab('New').click());
    expect(newConversationRow('Reviewer').disabled).toBe(false);
    await act(async () => tab('Continue').click());
    await act(async () => row('Busy review').click());
    expect(props.onContinueConversation).not.toHaveBeenCalled();
    await render({
      conversations: conversations.map((conversation) => ({
        ...conversation,
        disabledReason: undefined,
      })),
    });
    expect(row('Busy review').disabled).toBe(false);
    expect(trigger().getAttribute('aria-describedby')).toBeNull();
    await act(async () => row('Busy review').click());
    expect(props.onContinueConversation).toHaveBeenCalledWith('busy');
  });

  it('does not silently turn a disappeared continuation into a new conversation', async () => {
    await render({
      selectedNodeId: 'gone',
      unavailableReason: {
        kind: 'unavailable',
        message: 'The destination was removed',
      },
    });
    expect(trigger().textContent).toBe('Conversation unavailable');
    expect(trigger().querySelector('.text-warning-fg')).not.toBeNull();
    await openMenu();
    expect(menu()?.textContent).toContain('The destination was removed');
    expect(props.onNewConversation).not.toHaveBeenCalled();
    expect(props.onContinueConversation).not.toHaveBeenCalled();
    expect(row('Second review').disabled).toBe(false);
  });

  it('uses bind-time avatar snapshots and aliases when a conversation Profile is missing', async () => {
    const fallbackIcon = { shape: 'circle', color: 'blue' } as const;
    await render({
      profiles: [],
      selectedNodeId: 'first',
      conversations: [{ ...required(conversations[0]), fallbackIcon }],
    });
    expect(trigger().getAttribute('aria-label')).toContain('Old alias');
    expect(
      JSON.parse(
        required(
          trigger().querySelector('[data-avatar]')?.getAttribute('data-avatar'),
        ),
      ),
    ).toEqual({ kind: 'external', alias: 'Old alias', icon: fallbackIcon });
  });

  it('disables the trigger and all already-open choices during a caller-owned lock', async () => {
    await render({ disabled: true });
    await openMenu();
    expect(menu()).toBeNull();
    expect(props.onRefreshProfiles).not.toHaveBeenCalled();
    await render({ disabled: false });
    await openMenu();
    await render({ disabled: true });
    const items = [
      ...required(menu()).querySelectorAll<HTMLButtonElement>(
        '[role="menuitem"]',
      ),
    ];
    expect(items.every((item) => item.disabled)).toBe(true);
    await act(async () => items.forEach((item) => item.click()));
    expect(props.onContinueConversation).not.toHaveBeenCalled();
    expect(props.onNewConversation).not.toHaveBeenCalled();
  });

  it('supports keyboard opening, roving focus, disabled-row skipping, Escape and Tab dismissal', async () => {
    await render({ selectedNodeId: 'first' });
    trigger().focus();
    await key(trigger(), 'ArrowDown');
    // The tabs come first in the menu, then the rows of the open tab.
    expect(document.activeElement).toBe(tab('Continue'));
    await key(document.activeElement, 'ArrowDown');
    expect(document.activeElement).toBe(tab('New'));
    await key(document.activeElement, 'ArrowDown');
    expect(document.activeElement).toBe(row('First review'));
    await key(document.activeElement, 'End');
    expect(document.activeElement).toBe(row('Second review'));
    await key(document.activeElement, 'ArrowUp');
    expect(document.activeElement).toBe(row('First review'));
    await key(document.activeElement, 'Home');
    expect(document.activeElement).toBe(tab('Continue'));
    await key(document.activeElement, 'Escape');
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(trigger());
    await key(trigger(), 'ArrowUp');
    expect(document.activeElement).toBe(row('Second review'));
    await key(document.activeElement, 'Tab');
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it.each(['mouse', 'touch'])(
    'moves focus into a %s-opened menu and restores it after keyboard dismissal or choice',
    async (pointerType) => {
      await render({ selectedNodeId: 'first' });
      const previousFocus = document.createElement('div');
      previousFocus.tabIndex = 0;
      required(container).append(previousFocus);
      previousFocus.focus();
      await act(async () => {
        trigger().dispatchEvent(
          new PointerEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            pointerType,
          }),
        );
      });
      await openMenu();
      expect(document.activeElement).toBe(tab('Continue'));
      await key(document.activeElement, 'End');
      expect(document.activeElement).toBe(row('Second review'));
      await key(document.activeElement, 'ArrowUp');
      expect(document.activeElement).toBe(row('First review'));
      await key(document.activeElement, 'Escape');
      await act(async () => {
        await new Promise((resolve) => requestAnimationFrame(resolve));
      });
      expect(menu()).toBeNull();
      expect(document.activeElement).toBe(trigger());
      await openMenu();
      expect(document.activeElement).toBe(tab('Continue'));
      await act(async () => row('First review').click());
      expect(props.onContinueConversation).toHaveBeenCalledExactlyOnceWith(
        'first',
      );
      expect(menu()).toBeNull();
      await act(async () => {
        await new Promise((resolve) => requestAnimationFrame(resolve));
      });
      expect(document.activeElement).toBe(trigger());
    },
  );

  it('shows no focus ring in a menu opened with a pointer until the keyboard is used', async () => {
    await render({ selectedNodeId: 'first' });
    await act(async () => {
      trigger().dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          pointerType: 'mouse',
        }),
      );
    });
    await openMenu();
    const content = required(menu()?.querySelector('[data-quiet]'));
    // Focus still moves into the menu for assistive technology.
    expect(document.activeElement).toBe(tab('Continue'));
    expect(content.className).toContain('focus-visible]:ring-0');
    await key(document.activeElement, 'ArrowDown');
    expect(menu()?.querySelector('[data-quiet]')).toBeNull();
  });

  it('opens from the edge and with the width its caller asks for', async () => {
    await render({
      menuAlign: 'bottom-left',
      menuOffset: { x: -9, y: 23 },
      menuClassName: 'w-[302px]',
    });
    await openMenu();
    expect(menu()?.className).toContain('w-[302px]');
    expect(menu()?.className).not.toContain('w-80');
  });

  it('preserves pointer selection, marks portalled chrome, and does not cancel touch activation', async () => {
    await render();
    const mouseDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
    });
    const touchDown = new PointerEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      pointerType: 'touch',
    });
    await act(async () => {
      trigger().dispatchEvent(mouseDown);
      trigger().dispatchEvent(touchDown);
    });
    expect(mouseDown.defaultPrevented).toBe(true);
    expect(touchDown.defaultPrevented).toBe(false);
    expect(ancestorPointer).not.toHaveBeenCalled();
    await openMenu();
    expect(ancestorClick).not.toHaveBeenCalled();
    expect(menu()?.closest('[data-floating-chrome]')).not.toBeNull();
    expect(menu()?.firstElementChild?.className).toContain('overflow-y-auto');
    expect(menu()?.className).toContain('max-w-');
    await act(async () => {
      document.body.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true }),
      );
    });
    expect(menu()).toBeNull();
    expect(props.onNewConversation).not.toHaveBeenCalled();
  });

  it('clamps a tall menu within a short viewport and keeps its parent portal and empty selection', async () => {
    vi.stubGlobal('innerWidth', 320);
    vi.stubGlobal('innerHeight', 240);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      function (this: HTMLElement) {
        if (this.classList.contains('w-80')) {
          return new DOMRect(0, 0, 296, 180);
        }
        return new DOMRect(250, 100, 40, 32);
      },
    );
    await render({ binding: null }, true);
    await openMenu();
    const panel = required(menu());
    expect(panel.closest('.picker-test-parent')).not.toBeNull();
    const x = Number.parseFloat(panel.style.left);
    const y = Number.parseFloat(panel.style.top);
    expect(x).toBeGreaterThanOrEqual(12);
    expect(x + 296).toBeLessThanOrEqual(308);
    expect(y).toBeGreaterThanOrEqual(12);
    expect(y + 180).toBeLessThanOrEqual(228);
    expect(panel.style.getPropertyValue('--popover-available-height')).toBe(
      '216px',
    );
    expect(panel.firstElementChild?.className).toContain('overflow-y-auto');
    expect(panel.firstElementChild?.className).toContain('overscroll-contain');
    expect(menu()?.querySelector('[aria-current]')).toBeNull();
    expect(menu()?.querySelector('[role="menuitem"].text-info-fg')).toBeNull();
    await act(async () => row('Second review').click());
    expect(props.onContinueConversation).toHaveBeenCalledWith('second');
    expect(document.querySelector('.picker-test-parent')).not.toBeNull();
  });

  it('provides matching localized picker keys and renders Chinese labels', async () => {
    expect(Object.keys(en.toolbar.inkAgentPicker).sort()).toEqual(
      Object.keys(zh.toolbar.inkAgentPicker).sort(),
    );
    await i18n.changeLanguage('zh-CN');
    await render({ binding: null, conversations: [] });
    expect(trigger().textContent).toBe('选择 Agent');
    await openMenu();
    expect(menu()?.textContent).toContain('新建会话');
    expect(menu()?.textContent).not.toContain('继续');
    expect(menu()?.textContent).not.toContain('当前画布暂无可继续的会话');
    await render({ conversations });
    expect(menu()?.textContent).toContain('继续');
    expect(menu()?.textContent).not.toContain('当前画布');
  });

  describe('Space Assistant', () => {
    it('offers no Space Assistant unless it is on', async () => {
      await render();
      await openMenu();
      expect(menu()?.textContent).not.toContain(en.spaceAssistant.name);
    });

    it('lists it first, and chooses it', async () => {
      const onSelect = vi.fn();
      await render({ spaceAssistant: { selected: false, onSelect } });
      await openMenu();
      const items = [
        ...required(menu()).querySelectorAll<HTMLButtonElement>(
          '[role="menuitem"]',
        ),
      ];
      expect(items[0]?.textContent).toContain(en.spaceAssistant.name);
      // It reads as an option, not a heading: a hint, no fill, a rule under it.
      expect(items[0]?.textContent).toContain(en.spaceAssistant.hint);
      expect(items[0]?.getAttribute('aria-current')).toBeNull();
      // Like the rows below it, it carries an icon.
      expect(items[0]?.querySelector('svg')).not.toBeNull();
      expect(items[0]?.nextElementSibling?.getAttribute('role')).toBe(
        'separator',
      );
      await act(async () => items[0]?.click());
      expect(onSelect).toHaveBeenCalledTimes(1);
      expect(menu()).toBeNull();
    });

    it('names it on the trigger when chosen, and marks it in the menu', async () => {
      await render({
        binding: null,
        spaceAssistant: { selected: true, onSelect: vi.fn() },
        conversations: [],
      });
      expect(trigger().textContent).toContain(en.spaceAssistant.name);
      // The button that names it shows the same icon.
      expect(trigger().querySelector('svg.lucide-sparkles')).not.toBeNull();
      await openMenu();
      expect(row(en.spaceAssistant.name).getAttribute('aria-current')).toBe(
        'true',
      );
      // Chosen, it shows the check instead of the hint.
      expect(row(en.spaceAssistant.name).textContent).not.toContain(
        en.spaceAssistant.hint,
      );
    });

    it('marks one current destination: with the assistant chosen, the last conversation used is not also checked', async () => {
      await render({
        selectedNodeId: 'first',
        spaceAssistant: { selected: true, onSelect: vi.fn() },
      });
      await openMenu();
      const checked = [
        ...required(menu()).querySelectorAll('[aria-current="true"]'),
      ];
      expect(checked).toHaveLength(1);
      expect(checked[0]?.textContent).toContain(en.spaceAssistant.name);
    });

    it('marks only the conversation chosen when the assistant is not', async () => {
      await render({
        selectedNodeId: 'first',
        spaceAssistant: { selected: false, onSelect: vi.fn() },
      });
      await openMenu();
      const checked = [
        ...required(menu()).querySelectorAll('[aria-current="true"]'),
      ];
      expect(checked).toHaveLength(1);
      expect(checked[0]?.textContent).not.toContain(en.spaceAssistant.name);
    });

    it('calls the other Spaces row by what it holds, so it is not read as the rest of the Spaces', async () => {
      await render({
        spaceAssistant: { selected: false, onSelect: vi.fn() },
        hasOtherSpaces: true,
        onToggleOtherSpaces: vi.fn(),
      });
      await openMenu();
      const continueTab = [
        ...required(menu()).querySelectorAll<HTMLElement>(
          '[role="menuitemradio"]',
        ),
      ].find(
        (tab) => tab.textContent === en.toolbar.inkAgentPicker.continueTab,
      );
      await act(async () => continueTab?.click());
      expect(menu()?.textContent).toContain(
        en.toolbar.inkAgentPicker.otherSpaceConversations,
      );
    });

    it('is written in Chinese too', async () => {
      await i18n.changeLanguage('zh-CN');
      await render({
        binding: null,
        spaceAssistant: { selected: true, onSelect: vi.fn() },
        conversations: [],
      });
      expect(trigger().textContent).toContain(zh.spaceAssistant.name);
    });
  });
});
