// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { createRequire } from 'node:module';

import { afterEach, expect, it, vi } from 'vitest';

import { loadKit } from '../scripts/install.mjs';

const require = createRequire(
  new URL('../../../apps/web/package.json', import.meta.url),
);
const { Window } = await import(require.resolve('happy-dom'));
let window;

afterEach(async () => {
  await window?.happyDOM.close();
});

async function setup() {
  const { content } = await loadKit();
  const html = content['assets/setup-form.html'];
  window = new Window({ settings: { enableJavaScriptEvaluation: false } });
  window.document.write(html);
  const script = window.document.querySelector('script').textContent;
  window.eval(`${script}
    globalThis.setup = {
      readFormValues, validateValues, applyConfigSnapshot,
      setProfiles(value) {
        profiles = value;
        renderProfileOptions(fixingSelect.value, coordinatorSelect.value);
        renderModelOptions();
      },
      setInvoke(handler) { invoke = handler; hostPort = {}; },
    };
  `);
  const profile = {
    id: 'coding-profile',
    models: [
      { id: 'code-model', label: 'Coding' },
      { id: 'chat-model', label: 'Chat' },
    ],
    thoughtLevels: [
      { id: 'low', label: 'Low' },
      { id: 'high', label: 'High' },
    ],
    defaultModel: 'code-model',
  };
  window.setup.setProfiles([profile, { ...profile, id: 'other-profile' }]);
  const apply = (values = {}) =>
    window.setup.applyConfigSnapshot(
      {
        status: 'ready',
        revision: 'rev-1',
        value: {
          schemaVersion: 1,
          values: {
            codebasePath: '/projects/example',
            fixingProfileId: 'coding-profile',
            ...values,
          },
          confirmedByUser: true,
        },
      },
      true,
    );
  apply();
  const field = (id) => window.document.getElementById(id);
  const change = (id, value) => {
    field(id).value = value;
    field(id).dispatchEvent(new window.Event('change', { bubbles: true }));
  };
  return { apply, field, change, profile };
}

it('keeps roles independent and resets only preferences affected by a Profile change', async () => {
  const { apply, field, change } = await setup();
  apply({
    fixingModel: 'code-model',
    fixingThoughtLevel: 'high',
    coordinatorModel: 'chat-model',
    coordinatorThoughtLevel: 'low',
  });
  expect(field('coordinatorModel').value).toBe('chat-model');
  change('fixingProfileId', 'other-profile');
  expect(field('fixingModel').value).toBe('');
  expect(field('coordinatorModel').value).toBe('');
  expect(field('coordinatorThoughtLevel').value).toBe('');

  apply({
    coordinatorProfileId: 'other-profile',
    fixingModel: 'code-model',
    coordinatorModel: 'chat-model',
  });
  change('fixingProfileId', 'other-profile');
  expect(field('coordinatorModel').value).toBe('chat-model');
  change('coordinatorProfileId', '');
  expect(field('coordinatorModel').value).toBe('');
});

it('preserves saved cold preferences, discovers explicitly, and rejects stale warm choices', async () => {
  const { apply, field, profile } = await setup();
  window.setup.setProfiles([{ id: profile.id }]);
  apply({ fixingModel: 'code-model', coordinatorModel: 'chat-model' });
  expect(field('coordinatorModel').value).toBe('chat-model');
  expect(window.setup.validateValues(window.setup.readFormValues())).toBeNull();
  const invoke = vi.fn(async () => ({ profiles: [profile] }));
  window.setup.setInvoke(invoke);
  field('discover-models-btn').click();
  await vi.waitFor(() =>
    expect(field('discover-models-btn').disabled).toBe(false),
  );
  expect(invoke).toHaveBeenCalledWith('list-profiles', { discover: true });
  expect(field('fixingModel').value).toBe('code-model');
  expect(field('coordinatorModel').value).toBe('chat-model');
  apply({ coordinatorModel: 'missing-model' });
  expect(window.setup.validateValues(window.setup.readFormValues())).toContain(
    'coordinatorModel is not offered',
  );
});

it('submits only Coordinator overrides, omits blanks, and reports discovery failures', async () => {
  const { apply, field } = await setup();
  const invoke = vi.fn(async (action) => {
    if (action === 'save-config') return { revision: 'rev-2' };
    if (action === 'inspect-prompt-frame')
      return {
        nodes: [{ absolutePosition: { x: 0, y: 0 }, size: { height: 100 } }],
      };
    if (action === 'inspect-coordinators') return { nodes: [] };
    if (action === 'create-coordinator')
      return { nodeId: 'node-coordinator', threadId: 'thread-coordinator' };
    throw new Error('Discovery unavailable');
  });
  window.setup.setInvoke(invoke);
  apply({
    fixingModel: 'code-model',
    fixingThoughtLevel: 'high',
    coordinatorModel: 'chat-model',
    coordinatorThoughtLevel: 'low',
  });
  field('setup-form').dispatchEvent(
    new window.Event('submit', { cancelable: true }),
  );
  await vi.waitFor(() =>
    expect(invoke).toHaveBeenCalledWith('create-coordinator', {
      profileId: 'coding-profile',
      workingDirPath: '/projects/example',
      model: 'chat-model',
      thoughtLevel: 'low',
      position: { x: 0, y: 164 },
    }),
  );
  await vi.waitFor(() => expect(field('complete-btn').disabled).toBe(false));
  invoke.mockClear();
  apply({ fixingModel: 'code-model', fixingThoughtLevel: 'high' });
  field('setup-form').dispatchEvent(
    new window.Event('submit', { cancelable: true }),
  );
  await vi.waitFor(() =>
    expect(invoke).toHaveBeenCalledWith('create-coordinator', {
      profileId: 'coding-profile',
      workingDirPath: '/projects/example',
      position: { x: 0, y: 164 },
    }),
  );
  await vi.waitFor(() => expect(field('complete-btn').disabled).toBe(false));
  field('discover-models-btn').click();
  await vi.waitFor(() =>
    expect(field('notice').textContent).toBe('Discovery unavailable'),
  );
});
