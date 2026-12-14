// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useSettingsUiStore } from '@/store/settingsUiStore';

import { AgentMenuOptions } from './agentMenu';
import { AgentSelector } from './AgentSelector';

import type { AgentProfileView } from '@huabu/shared';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('../../Common/Button', () => ({
  Button: ({
    children,
    tone: _tone,
    variant: _variant,
    size: _size,
    tooltipWrapperClassName: _tooltipWrapperClassName,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & {
    tone?: string;
    variant?: string;
    size?: string;
    tooltipWrapperClassName?: string;
  }) => <button {...props}>{children}</button>,
}));

const profiles: AgentProfileView[] = [
  {
    id: 'reviewer',
    alias: 'Reviewer',
    agentletId: 'machine-a',
    workingDirPath: '/work/reviewer',
    launch: {
      kind: 'acp-command',
      command: 'copilot --acp',
    },
    metadata: { cliId: 'copilot' },
  },
  {
    id: 'command',
    alias: 'External Command',
    agentletId: 'machine-a',
    workingDirPath: '/work/command',
    launch: { kind: 'acp-command', command: 'copilot --acp' },
    metadata: { cliId: 'copilot' },
  },
];

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

describe('AgentMenuOptions', () => {
  it('lists separate Profiles that share an agentlet and CLI under External Agents', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(
        <AgentMenuOptions
          heading="Agents"
          currentBinding={{ kind: 'internal' }}
          currentMode="ask"
          profiles={profiles}
          onSelect={vi.fn()}
        />,
      );
    });

    expect(container.textContent).toContain('Reviewer');
    expect(container.textContent).toContain('chat.modeChat');
    expect(container.textContent).toContain('chat.modeAgent');
    expect(container.textContent).toContain('chat.externalAgents');
    expect(container.textContent).toContain('External Command');
    const externalHeading = [
      ...container.querySelectorAll('[role="presentation"]'),
    ].find((element) => element.textContent === 'chat.externalAgents');
    // The shared label, with the Agent menus' 16px line so it is a 24px box.
    expect(externalHeading?.className).toContain('text-fg-muted');
    expect(externalHeading?.className).toContain('leading-4');
    expect(externalHeading?.className).not.toContain('leading-[18px]');
    expect(externalHeading?.parentElement?.className).toBe('mt-2 first:mt-0');
    expect(container.querySelectorAll('[role="separator"]')).toHaveLength(0);
    // A row is the shared menu item with the Agent menus' 8px radius.
    const externalRow = container.querySelectorAll('[role="menuitem"]')[2];
    expect(externalRow?.classList.contains('rounded-lg')).toBe(true);
    expect(externalRow?.classList.contains('rounded-md')).toBe(false);
  });

  it('shows an external Agent by its full alias, and keeps the alias in its tooltip when it is the current one', () => {
    const alias = 'Codex (192.168.0.106: darwin arm64)';
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() =>
      root?.render(
        <AgentMenuOptions
          heading="Agents"
          currentBinding={{
            kind: 'external',
            profileId: 'reviewer',
            alias,
          }}
          currentMode="ask"
          currentRowTitle="Current agent"
          profiles={[
            { ...profiles[0], alias },
            {
              ...profiles[1],
              alias: 'Reviewer (draft)',
            },
          ]}
          onSelect={vi.fn()}
        />,
      ),
    );
    const rows = [...container.querySelectorAll('[role="menuitem"]')];
    const current = rows.find((row) => row.textContent === alias);
    const other = rows.find((row) => row.textContent === 'Reviewer (draft)');
    expect(current?.getAttribute('title')).toBe(`${alias} — Current agent`);
    expect(other?.getAttribute('title')).toBe('Reviewer (draft)');
  });

  it('keeps a separator for the trailing Add agent action only', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() =>
      root?.render(
        <AgentMenuOptions
          heading="Agents"
          currentBinding={{ kind: 'internal' }}
          currentMode="ask"
          profiles={profiles}
          onSelect={vi.fn()}
          onAddAgent={vi.fn()}
        />,
      ),
    );
    const separators = container.querySelectorAll('[role="separator"]');
    expect(separators).toHaveLength(1);
    expect(separators[0].nextElementSibling?.textContent).toBe('chat.addAgent');
  });

  it('selects the chosen Profile identity without changing the current mode', () => {
    const onSelect = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(
        <AgentMenuOptions
          heading="Agents"
          currentBinding={{
            kind: 'external',
            profileId: 'reviewer',
            alias: 'Reviewer',
          }}
          currentMode="operate"
          profiles={profiles}
          onSelect={onSelect}
        />,
      );
    });
    const choice = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'External Command',
    );
    act(() => choice?.click());
    expect(onSelect).toHaveBeenCalledWith({
      mode: 'operate',
      binding: {
        kind: 'external',
        profileId: 'command',
        alias: 'External Command',
      },
    });
  });
});

describe('AgentSelector', () => {
  it('offers direct Built-In configuration without any external Profile', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    useSettingsUiStore.getState().close();
    try {
      await act(() => {
        root?.render(
          <AgentSelector
            currentBinding={{ kind: 'internal' }}
            currentMode="ask"
            profiles={[]}
            editable
            onSelect={vi.fn()}
          />,
        );
      });
      const setup = container.querySelector<HTMLButtonElement>(
        '[aria-label="settings.builtInPiConfigure"]',
      );
      expect(setup).not.toBeNull();
      expect(setup?.disabled).toBe(false);
      await act(() => setup?.click());
      expect(useSettingsUiStore.getState()).toMatchObject({
        isOpen: true,
        requestedTab: 'builtIn',
      });
    } finally {
      useSettingsUiStore.getState().close();
    }
  });

  it.each([true, false])(
    'omits the chevron while preserving editable=%s behavior',
    async (editable) => {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      await act(() => {
        root?.render(
          <AgentSelector
            currentBinding={{
              kind: 'external',
              profileId: 'reviewer',
              alias: 'Reviewer',
            }}
            currentMode="operate"
            profiles={profiles}
            editable={editable}
            onSelect={vi.fn()}
          />,
        );
      });

      const trigger = container.querySelector('button');
      expect(trigger?.textContent).toBe('Reviewer');
      expect(container.querySelector('.lucide-chevron-down')).toBeNull();
      expect(trigger?.disabled).toBe(!editable);
      await act(() => trigger?.click());
      expect(trigger?.getAttribute('aria-expanded')).toBe(
        editable ? 'true' : null,
      );
      if (editable) {
        expect(document.body.textContent).toContain('External Command');
      }
    },
  );

  describe('with the Space Assistant', () => {
    function renderSelector(spaceAssistant?: {
      selected: boolean;
      onSelect: () => void;
    }) {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      return act(async () => {
        root?.render(
          <AgentSelector
            currentBinding={{ kind: 'internal' }}
            currentMode="operate"
            profiles={profiles}
            editable
            onSelect={vi.fn()}
            spaceAssistant={spaceAssistant}
          />,
        );
      });
    }

    it('offers it as the first row, and says so when chosen', async () => {
      const onSelect = vi.fn();
      await renderSelector({ selected: false, onSelect });
      const trigger = container?.querySelector('button');
      expect(trigger?.textContent).toBe('chat.modeAgent');
      await act(() => trigger?.click());
      const rows = [
        ...document.body.querySelectorAll<HTMLButtonElement>(
          '[role="menuitem"]',
        ),
      ];
      // An option like the others: a short hint while it is not chosen, and a rule under it.
      expect(rows[0]?.textContent).toBe(
        'spaceAssistant.namespaceAssistant.hint',
      );
      expect(rows[0]?.nextElementSibling?.getAttribute('role')).toBe(
        'separator',
      );
      await act(() => rows[0]?.click());
      expect(onSelect).toHaveBeenCalledTimes(1);
    });

    it('shows the Space Assistant instead of an Agent, with no Agent marked current', async () => {
      await renderSelector({ selected: true, onSelect: vi.fn() });
      const trigger = container?.querySelector('button');
      expect(trigger?.textContent).toBe('spaceAssistant.name');
      await act(() => trigger?.click());
      const rows = [
        ...document.body.querySelectorAll<HTMLButtonElement>(
          '[role="menuitem"]',
        ),
      ];
      expect(rows[0]?.querySelector('.lucide-check')).not.toBeNull();
      expect(
        rows.slice(1).some((row) => row.querySelector('.lucide-check')),
      ).toBe(false);
      // The Built-In Agent's settings do not apply to it.
      expect(
        container?.querySelector('[aria-label="settings.builtInPiConfigure"]'),
      ).toBeNull();
    });

    it('offers nothing extra when the Space Assistant is off', async () => {
      await renderSelector(undefined);
      await act(() => container?.querySelector('button')?.click());
      expect(document.body.textContent).not.toContain('spaceAssistant.name');
    });
  });
});
