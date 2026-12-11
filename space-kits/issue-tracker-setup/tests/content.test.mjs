// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import assert from 'node:assert/strict';
import { access, cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

import {
  buildSetupInteractiveView,
  extractConfigProfile,
  loadKit,
  parseConfiguration,
  resolveConfigurationValues,
  validateConfiguration,
} from '../scripts/install.mjs';

function configurationJson(values = {}, confirmedByUser = true) {
  return `${JSON.stringify(
    {
      schemaVersion: 1,
      values: {
        codebasePath: '',
        fixingProfileId: '',
        coordinatorProfileId: '',
        repository: '',
        worktreeRoot: '',
        developmentBaseRef: 'origin/main',
        pullRequestBase: 'main',
        ...values,
      },
      confirmedByUser,
    },
    null,
    2,
  )}\n`;
}

test('portable package links resolve, HTML/JSON assets stay portable, and Prompt bodies fit native UTF-8 budgets', async () => {
  const kit = await loadKit();
  for (const [file, content] of Object.entries(kit.content)) {
    if (file.endsWith('.md')) {
      for (const [, target] of content.matchAll(/\[[^\]]+]\((\.\/[^)#]+)\)/g)) {
        await access(new URL(`../${target}`, import.meta.url));
      }
    }
    if (file.startsWith('assets/')) {
      assert.doesNotMatch(
        content,
        /\/home\/|\/Users\/|microsoft\/Huabu|origin\/alpha|pnpm|node-[0-9a-f]{8}/,
      );
      if (file.endsWith('.md') || file.endsWith('.json')) {
        assert(
          Buffer.byteLength(content) < 10 * 1024,
          `${file} exceeds a Prompt asset budget`,
        );
      }
    }
  }
  assert(
    Buffer.byteLength(kit.content['assets/setup-form.html']) < 64 * 1024,
    'setup-form.html stays lightweight and self-contained',
  );
  assert.match(kit.content['assets/setup-form.html'], /配置完成/);
  assert.match(kit.content['assets/setup-form.html'], /huabu\.view\.intent/);

  const promptBytes =
    ['common-policy', 'issue-frame-layout', 'coordinator-prompt'].reduce(
      (total, file) =>
        total + Buffer.byteLength(kit.content[`assets/${file}.md`]),
      0,
    ) + Buffer.byteLength(kit.content['assets/configuration.json']);
  assert(promptBytes < 28 * 1024, 'Leave room for rendered Prompt wrappers');
  assert.equal(kit.content['assets/execution-note-contract.md'], undefined);
  assert.equal(kit.content['assets/configuration.md'], undefined);
  assert.equal(kit.content['assets/setup-instructions.txt'], undefined);
  assert.equal(kit.content['kit.json'], undefined);

  const view = buildSetupInteractiveView({
    configurationId: 'node-config',
    coordinatorPromptId: 'node-prompt',
  });
  assert.equal(view.bindings[0].bindingId, 'config');
  assert.equal(view.bindings[0].source.nodeId, 'node-config');
  const createAction = view.actions.find(
    (action) => action.actionId === 'create-coordinator',
  );
  assert.deepEqual(createAction, {
    actionId: 'create-coordinator',
    kind: 'agent.create',
    params: {
      start: false,
      label: 'Issue Tracker Coordinator',
      connectFromNodeIds: ['node-prompt'],
    },
  });

  const skill = kit.content['SKILL.md'];
  const folderName = new URL('../', import.meta.url).pathname
    .split('/')
    .filter(Boolean)
    .at(-1);
  assert.equal(folderName, 'issue-tracker-setup');
  assert.match(skill, new RegExp(`^---\\nname: ${folderName}\\n`));
  assert.match(skill, /Use when/);
  assert.match(skill, /Do not use/);
  assert.match(skill, /## Step 1\. Lay out Space content and Setup Form/);
  assert.match(
    skill,
    /## Step 2\. Configure and generate Coordinator in the Setup Form/,
  );
  assert.match(
    skill,
    /## Step 3\. Optional CLI validation \/ headless finalization/,
  );
  assert.match(skill, /HUABU_RFS_ENTRY/);
  assert.match(skill, /single Fixing Agent node/i);
});

test('script works from a standalone clone outside the Huabu checkout', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'issue-tracker-portable-'));
  try {
    await cp(new URL('../', import.meta.url), join(directory, 'kit'), {
      recursive: true,
    });
    const output = execFileSync(
      process.execPath,
      [join(directory, 'kit/scripts/install.mjs'), '--help'],
      { cwd: directory, encoding: 'utf8' },
    );
    assert.match(output, /Preview is read-only/);
    const { loadKit: standalone } = await import(
      pathToFileURL(join(directory, 'kit/scripts/install.mjs')).href
    );
    assert.deepEqual((await standalone()).content, (await loadKit()).content);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('configuration requires only codebasePath and fixingProfileId upfront while applying defaults and validating overrides', async () => {
  const kit = await loadKit();
  const validate = (value) =>
    validateConfiguration(
      configurationJson(value.values, value.confirmedByUser),
      kit.configurationSchema,
      [
        { id: 'external-test', alias: 'A project Agent' },
        { id: 'coordinator-only', alias: 'Coordinator Agent' },
      ],
    );
  const missing = validateConfiguration(
    kit.content['assets/configuration.json'],
    kit.configurationSchema,
    [],
  );
  assert(missing.includes('REQUIRED codebasePath'));
  assert(missing.includes('REQUIRED fixingProfileId'));
  assert(!missing.includes('REQUIRED repository'));
  assert(!missing.includes('REQUIRED worktreeRoot'));
  assert(!missing.includes('REQUIRED coordinatorProfileId'));
  assert(missing.includes('UNVERIFIED user confirmation'));

  const minimalConfig = {
    schemaVersion: 1,
    values: {
      codebasePath: 'D:\\projects\\example',
      fixingProfileId: 'external-test',
      coordinatorProfileId: '',
      repository: '',
      worktreeRoot: '',
      developmentBaseRef: 'origin/main',
      pullRequestBase: 'main',
    },
    confirmedByUser: true,
  };
  assert.deepEqual(validate(minimalConfig), []);
  assert.deepEqual(resolveConfigurationValues(minimalConfig.values), {
    codebasePath: 'D:\\projects\\example',
    fixingProfileId: 'external-test',
    coordinatorProfileId: 'external-test',
    fixingModel: null,
    fixingThoughtLevel: null,
    coordinatorModel: null,
    coordinatorThoughtLevel: null,
    repository: null,
    worktreeRoot: 'D:\\projects\\example-worktrees',
    developmentBaseRef: 'origin/main',
    pullRequestBase: 'main',
  });
  assert.equal(
    extractConfigProfile(configurationJson(minimalConfig.values)),
    'external-test',
  );

  const values = {
    repository: 'octo/example',
    codebasePath: 'D:\\projects\\example',
    worktreeRoot: 'D:\\worktrees',
    coordinatorProfileId: 'coordinator-only',
    fixingProfileId: 'external-test',
    developmentBaseRef: 'upstream/develop',
    pullRequestBase: 'develop',
  };
  const config = {
    schemaVersion: 1,
    values,
    confirmedByUser: true,
  };
  assert.deepEqual(validate(config), []);
  assert.equal(
    extractConfigProfile(configurationJson(values)),
    'coordinator-only',
  );
  assert.match(
    validate({
      ...config,
      values: { ...values, codebasePath: 'relative/path' },
    }).join('\n'),
    /INVALID codebasePath/,
  );
  assert.match(
    validate({
      ...config,
      values: { ...values, developmentBaseRef: 'upstream/../wrong' },
    }).join('\n'),
    /INVALID developmentBaseRef/,
  );
  assert.match(
    validate({
      ...config,
      values: { ...values, coordinatorProfileId: 'huabu' },
    }).join('\n'),
    /INVALID coordinatorProfileId/,
  );
  assert.match(
    validate({
      ...config,
      values: { ...values, fixingProfileId: 'huabu' },
    }).join('\n'),
    /INVALID fixingProfileId/,
  );
  assert.match(
    validate({ ...config, confirmedByUser: false }).join('\n'),
    /UNVERIFIED user confirmation/,
  );
});

test('JSON configuration rejects malformed shapes or unknown fields and preserves authored path values', async () => {
  const { configurationSchema } = await loadKit();
  const values = {
    codebasePath: 'D:\\projects\\example',
    fixingProfileId: 'external-test',
    repository: '',
    worktreeRoot: '/projects/with|pipe',
  };
  const content = configurationJson(values, true);
  assert.deepEqual(
    parseConfiguration(content).values.worktreeRoot,
    '/projects/with|pipe',
  );
  assert.deepEqual(
    validateConfiguration(content, configurationSchema, [
      { id: 'external-test' },
    ]),
    [],
  );
  const invalid = [
    ['| Field | Value |\n| --- | --- |', /Expected valid JSON configuration/],
    [
      '{"schemaVersion":2,"values":{},"confirmedByUser":true}',
      /schemaVersion: 1/,
    ],
    ['{"schemaVersion":1,"values":[],"confirmedByUser":true}', /values object/],
    [
      '{"schemaVersion":1,"values":{},"confirmedByUser":"yes"}',
      /boolean confirmedByUser/,
    ],
  ];
  for (const [body, message] of invalid) {
    assert.throws(() => parseConfiguration(body), message);
    assert.match(
      validateConfiguration(body, configurationSchema, []).join('\n'),
      /INVALID configuration/,
    );
  }
  assert.match(
    validateConfiguration(
      configurationJson({ ...values, typo: 'unexpected' }),
      configurationSchema,
      [{ id: 'external-test' }],
    ).join('\n'),
    /unknown configuration field/,
  );
  assert.match(
    validateConfiguration(
      configurationJson(values, false),
      configurationSchema,
      [{ id: 'external-test' }],
    ).join('\n'),
    /UNVERIFIED user confirmation/,
  );
});

test('role preferences validate independently, retain compatibility, and reject unavailable or unsafe options', async () => {
  const { configurationSchema } = await loadKit();
  const profiles = [
    {
      id: 'external-test',
      models: [{ id: 'chat-model' }, { id: 'code-model' }],
      thoughtLevels: [{ id: 'low' }, { id: 'high' }],
    },
  ];
  const values = {
    codebasePath: '/projects/example',
    fixingProfileId: 'external-test',
    fixingModel: 'code-model',
    fixingThoughtLevel: 'high',
    coordinatorModel: 'chat-model',
    coordinatorThoughtLevel: 'low',
  };
  const validate = (overrides = {}, catalogue = profiles) =>
    validateConfiguration(
      configurationJson({ ...values, ...overrides }),
      configurationSchema,
      catalogue,
    );
  assert.deepEqual(validate(), []);
  const resolved = resolveConfigurationValues(values);
  assert.equal(resolved.fixingModel, 'code-model');
  assert.equal(resolved.coordinatorModel, 'chat-model');
  assert.equal(
    resolveConfigurationValues({
      fixingProfileId: 'external-test',
      fixingModel: 'code-model',
      fixingThoughtLevel: 'high',
    }).coordinatorModel,
    null,
  );
  assert.equal(
    resolveConfigurationValues({ fixingThoughtLevel: 'high' })
      .coordinatorThoughtLevel,
    null,
  );
  for (const [key, value] of [
    ['fixingModel', 'unknown-model'],
    ['coordinatorModel', 'unknown-model'],
    ['fixingThoughtLevel', 'unsupported'],
    ['coordinatorThoughtLevel', 'unsupported'],
    ['fixingModel', 'bad model'],
    ['coordinatorModel', 'bad;model'],
    ['fixingModel', 'x'.repeat(257)],
    ['coordinatorThoughtLevel', 'x'.repeat(65)],
  ]) {
    assert.match(
      validate({ [key]: value }).join('\n'),
      new RegExp(`INVALID ${key}`),
    );
  }
  assert.deepEqual(validate({}, [{ id: 'external-test' }]), []);
  assert.deepEqual(
    validate({
      fixingModel: '',
      fixingThoughtLevel: '',
      coordinatorModel: '',
      coordinatorThoughtLevel: '',
    }),
    [],
  );
});

test('Single-Agent-node label examples identify the issue within the Agent budget without status words or suffixes', async () => {
  const { content } = await loadKit();
  const layout = content['assets/issue-frame-layout.md'];
  assert.match(layout, /single Fixing Agent node/i);
  assert.match(layout, /400x300/);
  assert.match(
    layout,
    /do not create a per-issue Frame or a separate Execution Note node/i,
  );
  assert.match(
    layout,
    /Agent: `<status emoji> <issue identity> · <stable issue title>`/,
  );
  const examples = [
    ...layout.matchAll(/\| [^|\n]+ \| `([🛠🟣⛔🚀✅] #\d+ · [^`]+)` \|/gu),
  ];
  assert(
    examples.length >= 2,
    'Include initial decision and delivery examples',
  );
  for (const [, agent] of examples) {
    assert.match(agent, /^(?:🛠|🟣|⛔|🚀|✅) #\d+ · \S.+$/u);
    assert(Array.from(agent).length <= 80, agent);
    assert.doesNotMatch(
      agent,
      /Approval Needed|In Progress|PR Prepared|Fixing Agent|· Agent|Issue Frame|\(2\)/,
    );
  }
});

test('installed contracts require acceptance-only dispatch, initial-prompt identities, and direct chat/label milestone handoff', async () => {
  const { content } = await loadKit();
  const coordinator = content['assets/coordinator-prompt.md'];
  assert.match(coordinator, /single Fixing Agent node/i);
  assert.match(
    coordinator,
    /do not create an Execution Note or per-issue Frame/i,
  );
  assert.match(
    coordinator,
    /wait only for prompt acceptance and confirmation of that existing Thread identity/,
  );
  assert.match(
    coordinator,
    /stop consuming the response and return control to the user/,
  );
  assert.match(
    coordinator,
    /Closing the response stream does not cancel the durable Agent turn/,
  );
  assert.match(
    coordinator,
    /Do not wait for, poll, or depend on receiving the final answer/,
  );
  assert.match(
    coordinator,
    /an HTTP connection or Thread announcement alone does not prove prompt acceptance/i,
  );
  assert.match(
    coordinator,
    /exposes no acceptance signal, report dispatch confirmation as blocked/,
  );
  assert.match(
    coordinator,
    /user asks, a runtime notification is available, or a dependent action requires it/,
  );
  assert.doesNotMatch(
    coordinator,
    /wait for the Agent to finish|wait for its final answer|SSE="\$\(/i,
  );
  assert.match(coordinator, /agent prompt --until-accepted/);
  assert.match(
    coordinator,
    /send its actual content directly to that same saved Thread/,
  );
  const safety = content['assets/fixing-agent-preamble.md'];
  assert.match(
    safety,
    /single Fixing Agent node without a separate Execution Note or per-issue Frame/,
  );
  assert.match(
    safety,
    /before ending each milestone turn|Before ending each milestone turn/,
  );
  assert.match(
    safety,
    /findings, decisions, validation evidence and the next required action/,
  );
  assert.match(
    safety,
    /synchronize your own Agent node label under \*\*Issue Frame Layout\*\*/,
  );
});
