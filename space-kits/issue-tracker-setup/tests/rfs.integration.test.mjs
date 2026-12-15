// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { cp, readFile, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { install, loadKit } from '../scripts/install.mjs';
import interactiveViewRoutes from '../../../apps/server/src/modules/interactive-view/interactive-view.route.js';
import rfsRoutes from '../../../apps/server/src/modules/remote_fs/rfs.route.js';
import { setRequestIdentity } from '../../../apps/server/src/modules/identity/request.js';
import { UNRESTRICTED_ACCESS } from '../../../apps/server/src/modules/identity/service.js';
import {
  getCanvasStore,
  resetStorageCache,
} from '../../../apps/server/src/modules/storage/index.js';
import { setWorkspacePath } from '../../../apps/server/src/modules/workspace.js';
import * as profiles from '../../../apps/server/src/modules/agent/selectable-agent-profile.js';
import {
  resolveSpacePrompt,
  resolveSpaceSkill,
} from '../../../apps/server/src/modules/agent/space-instruction-frames.js';
import { agentThreadService } from '../../../apps/server/src/modules/agent/agent-thread.service.js';
import { agenetes } from '../../../apps/server/src/modules/agent/agenetes/drivers.js';

const require = createRequire(
  new URL('../../../apps/server/package.json', import.meta.url),
);
const fastify = require('fastify');
let app;
let workspace;
let writes;
let requests;
let fetchImpl;
let authorizations = [];
const options = () => ({
  baseUrl: 'http://fixture/rfs/c1',
  token: 'fixture-only',
  installerNode: 'node-installer',
  fetchImpl,
});
const store = () => getCanvasStore('c1');

function configurationJson({ values = {}, confirmedByUser = true }) {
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

function fillConfiguration(nodeId) {
  store().writeNode(nodeId, {
    ...store().readNode(nodeId),
    content: configurationJson({
      values: {
        codebasePath: '/projects/example',
        fixingProfileId: 'project-profile',
      },
    }),
  });
}

beforeEach(async () => {
  workspace = mkdtempSync(join(tmpdir(), 'issue-tracker-rfs-'));
  resetStorageCache();
  setWorkspacePath(workspace);
  const profile = { id: 'project-profile', alias: 'Project coding Agent' };
  vi.spyOn(profiles, 'listAvailableAgentProfiles').mockReturnValue([profile]);
  vi.spyOn(profiles, 'requireSelectableAgentProfile').mockReturnValue(profile);
  vi.spyOn(agentThreadService, 'invoke').mockImplementation(() => {
    throw new Error('Installer must never invoke an Agent');
  });
  vi.spyOn(agenetes, 'create').mockImplementation(() => {
    throw new Error('Installer must never realize a workload');
  });
  store().write({
    canvasId: 'c1',
    title: 'Blank Kit fixture',
    version: 1,
    state: {
      nodes: [
        {
          id: 'node-installer',
          type: 'question',
          position: { x: 100, y: 200 },
          data: {
            threadId: 'thread-installer',
            agentBindingPolicy: 'fixed',
            agentBinding: {
              kind: 'external',
              profileId: profile.id,
              alias: profile.alias,
            },
          },
        },
      ],
      edges: [],
    },
    createdAt: 1,
    updatedAt: 1,
  });
  store().writeNode('node-installer', {
    nodeId: 'node-installer',
    type: 'question',
    label: 'Installer',
    content: '',
  });
  app = fastify();
  // The RFS transport resolves the machine token to this principal. The
  // CLI sends a request id with every execute, which the route accepts
  // only from an authenticated caller.
  app.addHook('onRequest', async (request) => {
    authorizations.push(request.headers.authorization);
    setRequestIdentity(request, {
      principal: { principalId: 'huabu-agentlet', kind: 'bot' },
      member: true,
      owner: true,
      access: UNRESTRICTED_ACCESS,
    });
  });
  await app.register(rfsRoutes, { prefix: '/rfs' });
  await app.register(interactiveViewRoutes, {
    prefix: '/api/interactive-views',
  });
  await app.ready();
  writes = [];
  requests = [];
  authorizations = [];
  fetchImpl = async (url, init) => {
    const path = new URL(url).pathname;
    requests.push({ path, ...init });
    if (init.method === 'POST' && !path.endsWith('/query')) {
      writes.push({ path, ...init });
    }
    const response = await app.inject({
      method: init.method,
      url: path,
      headers: init.headers,
      payload: init.body,
    });
    return new Response(response.rawPayload, {
      status: response.statusCode,
      headers: response.headers,
    });
  };
});

afterEach(async () => {
  await app.close();
  vi.restoreAllMocks();
  resetStorageCache();
  rmSync(workspace, { recursive: true, force: true });
});

it.each([
  {
    kit: 'paper-reviewer-setup',
    role: 'Paper Reviewer',
    workflowLabel: 'Paper Review Workflow',
    skill: 'paper review',
    workflow: 'review-workflow.md',
    areas: ['Papers', 'Discussion', 'Review Drafts'],
  },
  {
    kit: 'paper-scout-setup',
    role: 'Paper Scout',
    workflowLabel: 'Paper Scout Workflow',
    skill: 'paper scout',
    workflow: 'scout-workflow.md',
    areas: ['Research Questions', 'Candidate Papers', 'Comparisons'],
  },
])(
  'materializes $kit assets through native RFS with targeted Prompt and lazy portable workflow',
  async ({ kit, role, skill, workflow, workflowLabel, areas }) => {
    const asset = (file) =>
      readFile(new URL(`../../${kit}/assets/${file}`, import.meta.url), 'utf8');
    const execute = async (command) => {
      const response = await app.inject({
        method: 'POST',
        url: '/rfs/c1/execute',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ commands: [command] }),
      });
      expect(response.statusCode).toBe(200);
      const result = response.json().results[0];
      expect(result.applied).toBe(true);
      return result;
    };
    const roots = await execute({
      type: 'CREATE_NODES',
      nodes: [`prompt: ${role.toLowerCase()}`, `skill: ${skill}`, ...areas].map(
        (label, index) => ({
          nodeType: 'frame',
          data: { label },
          position: { x: 700 + index * 600, y: 0 },
          size: { width: 520, height: 500 },
        }),
      ),
    });
    const promptId = roots.nodes[0].nodeId;
    const skillId = roots.nodes[1].nodeId;
    const promptContent = await asset('role-prompt.md');
    const workflowContent = await asset(workflow);
    const helper =
      kit === 'paper-scout-setup' ? await asset('paper-scout.mjs') : null;
    const notes = await execute({
      type: 'CREATE_NODES',
      nodes: [
        {
          parentId: promptId,
          label: `${role} Instructions`,
          content: promptContent,
        },
        { parentId: skillId, label: workflowLabel, content: workflowContent },
        ...(helper
          ? [
              {
                parentId: skillId,
                label: 'Paper Scout Helper',
                content: `\`\`\`javascript\n${helper}\`\`\`\n`,
              },
            ]
          : []),
      ].map(({ parentId, label, content }, index) => ({
        nodeType: 'note',
        parentId,
        data: { label, content },
        position: { x: 20, y: index === 2 ? 270 : 64 },
        size: { width: 440, height: 180 },
      })),
    });
    const creation = await app.inject({
      method: 'POST',
      url: '/rfs/c1/agent',
      headers: {
        'content-type': 'application/json',
        'x-huabu-agent-start': 'false',
      },
      payload: JSON.stringify({
        profileId: 'project-profile',
        position: { x: 700, y: 570 },
      }),
    });
    expect(creation.statusCode).toBe(201);
    const agent = creation.json();
    await execute({
      type: 'CONNECT_NODES',
      edges: [{ source: promptId, target: agent.nodeId }],
    });
    const prompt = await resolveSpacePrompt('c1', agent.nodeId);
    const other = await resolveSpacePrompt('c1', 'node-installer');
    expect(prompt.markdown).toContain(promptContent);
    expect(prompt.markdown).not.toContain(workflowContent);
    expect(other?.markdown ?? '').not.toContain(promptContent);
    const catalogue = await resolveSpaceSkill('c1');
    expect(catalogue.markdown).toContain(workflowLabel);
    expect(catalogue.markdown).not.toContain(workflowContent);
    expect(store().read().state.edges).toHaveLength(1);
    expect(agentThreadService.invoke).not.toHaveBeenCalled();
    expect(agenetes.create).not.toHaveBeenCalled();
    if (helper) {
      const helperId = notes.nodes[2].nodeId;
      const query = await app.inject({
        method: 'POST',
        url: '/rfs/c1/query',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ type: 'INSPECT_NODES', ids: [helperId] }),
      });
      const filename = query.json().result.nodes[0].filename;
      const download = await app.inject({
        method: 'GET',
        url: `/rfs/c1/download/${filename.split('/').map(encodeURIComponent).join('/')}`,
      });
      const body = download.body
        .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '')
        .trimStart();
      const recovered = body.match(/^```javascript\n([\s\S]*)```\s*$/)?.[1];
      expect(recovered).toBe(helper);
      const file = join(workspace, 'scout-from-space.mjs');
      await writeFile(file, recovered);
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [file, '--help'],
        { cwd: workspace },
      );
      expect(stdout).toContain('paper-scout.mjs search');
    }
  },
);

it('creates final instruction titles, a JSON Data Node configuration, and an HTML Setup Form without any ledger Note, then an idle Coordinator only after confirmation', async () => {
  const preview = await install(options());
  expect(preview.state).toBe('planned');
  expect(preview.configurationState).toBe('needs_configuration');
  expect(writes).toEqual([]);
  const initial = await install({ ...options(), apply: true });
  expect(initial.state).toBe('needs_configuration');
  expect(initial.coordinator).toBeNull();
  expect(writes.filter(({ path }) => path.endsWith('/agent'))).toHaveLength(0);
  expect(
    store()
      .read()
      .state.nodes.some((node) =>
        store().readNode(node.id)?.label?.includes('Installation Record'),
      ),
  ).toBe(false);
  const { nodes } = initial;
  const kit = await loadKit();
  for (const [role, file] of Object.entries({
    policy: 'common-policy',
    layout: 'issue-frame-layout',
    safety: 'fixing-agent-preamble',
    coordinatorInstructions: 'coordinator-prompt',
  })) {
    expect(store().readNode(nodes[role]).content).toBe(
      kit.content[`assets/${file}.md`],
    );
  }
  const configSidecar = store().readNode(nodes.configuration);
  expect(configSidecar.type).toBe('data');
  expect(JSON.parse(configSidecar.content)).toEqual(
    JSON.parse(kit.content['assets/configuration.json']),
  );
  const expectedLabels = {
    common: 'prompt: issue tracking common',
    coordinatorPrompt: 'prompt: issue tracking coordinator',
    fixingSkill: 'skill: issue fixing',
    configurationFrame: 'prompt: issue tracking configuration',
  };
  for (const [role, label] of Object.entries(expectedLabels)) {
    expect(store().readNode(nodes[role]).label).toBe(label);
  }
  const setupViewState = store()
    .read()
    .state.nodes.find((node) => node.id === nodes.setupView);
  expect(setupViewState?.type).toBe('web');
  expect(setupViewState?.parentId).toBeUndefined();
  expect(
    setupViewState?.data?.interactiveView?.bindings[0]?.source?.nodeId,
  ).toBe(nodes.configuration);
  const rendererResponse = await app.inject({
    method: 'GET',
    url: `/api/interactive-views/c1/${nodes.setupView}/renderer`,
  });
  expect(rendererResponse.statusCode).toBe(200);
  expect(rendererResponse.body).toBe(kit.content['assets/setup-form.html']);

  const initialPrompt = await resolveSpacePrompt('c1', 'node-installer');
  expect(initialPrompt.markdown).toContain('<data id=');
  expect(initialPrompt.markdown).toContain('"confirmedByUser": false');
  writes.length = 0;
  await install({ ...options(), nodes, apply: true });
  expect(writes).toEqual([]);
  fillConfiguration(nodes.configuration);
  const result = await install({ ...options(), nodes, apply: true });
  expect(result.state).toBe('ready');
  const geometry = await app.inject({
    method: 'POST',
    url: '/rfs/c1/query',
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify({
      type: 'INSPECT_NODES',
      ids: [
        nodes.coordinatorPrompt,
        result.coordinator.nodeId,
        nodes.fixingSkill,
        nodes.common,
      ],
    }),
  });
  const measured = new Map(
    geometry.json().result.nodes.map((node) => [node.id, node]),
  );
  const promptFrame = measured.get(nodes.coordinatorPrompt);
  const coordinator = measured.get(result.coordinator.nodeId);
  expect(coordinator.absolutePosition.x).toBe(promptFrame.absolutePosition.x);
  expect(
    coordinator.absolutePosition.y -
      promptFrame.absolutePosition.y -
      promptFrame.size.height,
  ).toBe(64);
  expect(measured.get(nodes.fixingSkill).absolutePosition.x).toBe(
    measured.get(nodes.common).absolutePosition.x,
  );
  for (const [role, label] of Object.entries(expectedLabels)) {
    expect(store().readNode(nodes[role]).label).toBe(label);
  }
  const prompt = await resolveSpacePrompt('c1', result.coordinator.nodeId);
  const otherPrompt = await resolveSpacePrompt('c1', 'node-installer');
  expect(prompt.diagnostics.truncated).toBe(false);
  expect(prompt.diagnostics.truncatedNoteIds).toEqual([]);
  expect(prompt.markdown).toContain('# Issue Tracker Coordinator');
  expect(prompt.markdown).toContain(
    'stop consuming the response and return control to the user',
  );
  expect(prompt.markdown).toContain(
    '`<status emoji> <issue identity> · <stable issue title>`',
  );
  expect(prompt.markdown).toContain(
    'do not create a per-issue Frame or a separate Execution Note node',
  );
  expect(prompt.markdown).toContain('before ending each milestone turn');
  expect(prompt.markdown).not.toContain('# Issue Execution Note Contract');
  expect(otherPrompt.markdown).not.toContain('# Issue Tracker Coordinator');
  expect(otherPrompt.markdown).toContain('# Issue Frame Layout');
  expect(otherPrompt.markdown).not.toContain('# Issue Execution Note Contract');
  const skill = await resolveSpaceSkill('c1');
  expect(skill.markdown).toContain('Fixing Agent Safety Contract');
  expect(skill.markdown).not.toContain(
    '## Implementation and delivery authority',
  );
  const creation = writes.filter(({ path }) => path.endsWith('/agent'));
  expect(creation).toHaveLength(1);
  expect(creation[0].headers['X-Huabu-Agent-Start']).toBe('false');
  expect(creation[0].headers['X-Huabu-Host-Thread-Id']).toBeUndefined();
  expect(JSON.parse(creation[0].body)).not.toHaveProperty('prompt');
  expect(JSON.parse(creation[0].body)).not.toHaveProperty('parentThreadId');
  expect(JSON.parse(creation[0].body).workingDirPath).toBe('/projects/example');
  expect(
    store()
      .read()
      .state.nodes.find((node) => node.id === result.coordinator.nodeId).data
      .agentLaunchOverrides,
  ).toEqual({ workingDirPath: '/projects/example' });
  expect(agentThreadService.invoke).not.toHaveBeenCalled();
  expect(agenetes.create).not.toHaveBeenCalled();
  expect(await agenetes.record(result.coordinator.threadId)).toBeUndefined();
  expect(
    requests.every(
      ({ headers }) => headers.Authorization === 'Bearer fixture-only',
    ),
  ).toBe(true);

  writes.length = 0;
  await install({ ...options(), apply: true });
  expect(writes).toEqual([]);
});

it('passes only Coordinator preferences through headless HTTP creation and preserves them on reruns', async () => {
  const step1 = await install({ ...options(), apply: true });
  const nodeId = step1.nodes.configuration;
  const values = {
    codebasePath: '/projects/example',
    fixingProfileId: 'project-profile',
    fixingModel: 'coding-model',
    fixingThoughtLevel: 'high',
    coordinatorModel: 'chat-model',
    coordinatorThoughtLevel: 'low',
  };
  store().writeNode(nodeId, {
    ...store().readNode(nodeId),
    content: configurationJson({ values }),
  });
  const ready = await install({ ...options(), apply: true });
  expect(ready.state).toBe('ready');
  const launch = () =>
    store()
      .read()
      .state.nodes.find(({ id }) => id === ready.coordinator.nodeId).data
      .agentLaunchOverrides;
  expect(launch()).toEqual({
    workingDirPath: '/projects/example',
    model: 'chat-model',
    thoughtLevel: 'low',
  });
  const creation = writes.filter(({ path }) => path.endsWith('/agent'));
  expect(JSON.parse(creation[0].body)).toMatchObject({
    model: 'chat-model',
    thoughtLevel: 'low',
  });
  store().writeNode(nodeId, {
    ...store().readNode(nodeId),
    content: configurationJson({
      values: { ...values, coordinatorModel: 'next-chat-model' },
    }),
  });
  writes.length = 0;
  await install({ ...options(), apply: true });
  expect(writes).toEqual([]);
  expect(launch().model).toBe('chat-model');
  expect(agentThreadService.invoke).not.toHaveBeenCalled();
  expect(agenetes.create).not.toHaveBeenCalled();
});

it('validates edited configuration for a non-Huabu repository without recreating or starting Agents', async () => {
  const step1 = await install({ ...options(), apply: true });
  fillConfiguration(step1.nodes.configuration);
  const ready = await install({
    ...options(),
    nodes: step1.nodes,
    apply: true,
  });
  const values = {
    repository: 'octo/example',
    codebasePath: '/projects/other',
    worktreeRoot: '/projects/worktrees',
    coordinatorProfileId: 'project-profile',
    fixingProfileId: 'project-profile',
    developmentBaseRef: 'upstream/develop',
    pullRequestBase: 'develop',
  };
  const configuration = {
    schemaVersion: 1,
    values,
    confirmedByUser: true,
  };
  const nodeId = step1.nodes.configuration;
  store().writeNode(nodeId, {
    ...store().readNode(nodeId),
    content: configurationJson(configuration),
  });
  writes.length = 0;
  const result = await install({ ...options(), apply: true });
  expect(result.state).toBe('ready');
  expect(result.coordinator).toEqual(ready.coordinator);
  expect(
    store()
      .read()
      .state.nodes.find((node) => node.id === ready.coordinator.nodeId).data
      .agentLaunchOverrides,
  ).toEqual({ workingDirPath: '/projects/example' });
  expect(writes).toEqual([]);
  expect(agentThreadService.invoke).not.toHaveBeenCalled();
  expect(agenetes.create).not.toHaveBeenCalled();

  configuration.confirmedByUser = false;
  store().writeNode(nodeId, {
    ...store().readNode(nodeId),
    content: configurationJson(configuration),
  });
  const changed = await install({ ...options(), apply: true });
  expect(changed.state).toBe('needs_configuration');
  expect(changed.configuration).toContain('UNVERIFIED user confirmation');
  expect(writes).toEqual([]);
});

it('does not let an explicit Profile bypass missing, invalid, or unconfirmed configuration', async () => {
  const explicit = { ...options(), profile: 'project-profile' };
  const step1 = await install({ ...explicit, apply: true });
  expect(step1.coordinator).toBeNull();
  const nodeId = step1.nodes.configuration;
  for (const [path, confirmedByUser] of [
    ['relative/path', true],
    ['/projects/example', false],
  ]) {
    store().writeNode(nodeId, {
      ...store().readNode(nodeId),
      content: configurationJson({
        values: { codebasePath: path, fixingProfileId: 'project-profile' },
        confirmedByUser,
      }),
    });
    const preview = await install(explicit);
    expect(preview.create).not.toContain('coordinator');
    const result = await install({ ...explicit, apply: true });
    expect(result.state).toBe('needs_configuration');
    expect(result.coordinator).toBeNull();
  }
  expect(writes.filter(({ path }) => path.endsWith('/agent'))).toHaveLength(0);
});

it('blocks non-empty and truncated preflights without any mutation', async () => {
  const original = fetchImpl;
  fetchImpl = async (url, init) => {
    const response = await original(url, init);
    if (
      url.endsWith('/query') &&
      JSON.parse(init.body).type === 'INSPECT_NODES'
    ) {
      const body = await response.json();
      body.result.truncated = true;
      return Response.json(body);
    }
    return response;
  };
  await expect(install({ ...options(), apply: true })).rejects.toThrow(
    /Incomplete/,
  );
  expect(writes).toEqual([]);
  fetchImpl = original;
  const canvas = store().read();
  canvas.state.nodes.push({
    id: 'node-unrelated',
    type: 'note',
    position: { x: 0, y: 0 },
    data: {},
  });
  store().write(canvas);
  store().writeNode('node-unrelated', {
    nodeId: 'node-unrelated',
    type: 'note',
    label: 'User work',
    content: 'Preserve me',
  });
  await expect(install({ ...options(), apply: true })).rejects.toThrow(
    /Non-empty/,
  );
  expect(writes).toEqual([]);
});

it('allows user notes and instruction edits after layout without blocking Coordinator creation', async () => {
  const step1 = await install({ ...options(), apply: true });
  const canvas = store().read();
  canvas.state.nodes.push({
    id: 'node-user-memo',
    type: 'note',
    position: { x: 50, y: 900 },
    data: {},
  });
  store().write(canvas);
  store().writeNode('node-user-memo', {
    nodeId: 'node-user-memo',
    type: 'note',
    label: 'My scratchpad',
    content: 'Personal notes while onboarding',
  });
  const policyNode = store().readNode(step1.nodes.policy);
  store().writeNode(step1.nodes.policy, {
    ...policyNode,
    content: `${policyNode.content}\nCustom team note.\n`,
  });
  fillConfiguration(step1.nodes.configuration);

  const finalized = await install({
    ...options(),
    nodes: step1.nodes,
    apply: true,
  });
  expect(finalized.state).toBe('ready');
  expect(finalized.coordinator?.threadId).toBeTruthy();
  expect(store().readNode('node-user-memo').content).toBe(
    'Personal notes while onboarding',
  );
  expect(store().readNode(step1.nodes.policy).content).toContain(
    'Custom team note.',
  );
});

it('rejects partial/ambiguous Frames and rejected commands cleanly', async () => {
  const step1 = await install({ ...options(), apply: true });
  const canvas = store().read();
  canvas.state.nodes = canvas.state.nodes.filter(
    (node) => node.id !== step1.nodes.fixingSkill,
  );
  store().write(canvas);
  writes.length = 0;
  await expect(install({ ...options(), apply: true })).rejects.toThrow(
    /Incomplete or ambiguous/,
  );
  await expect(
    install({ ...options(), nodes: step1.nodes, apply: true }),
  ).rejects.toThrow(/Missing or changed setup node for fixingSkill/);
  expect(writes).toEqual([]);
});

it('does not duplicate a Coordinator when its creation response is lost', async () => {
  const step1 = await install({ ...options(), apply: true });
  fillConfiguration(step1.nodes.configuration);
  const original = fetchImpl;
  fetchImpl = async (url, init) => {
    const response = await original(url, init);
    if (url.endsWith('/agent')) throw new Error('Lost Agent response');
    return response;
  };
  await expect(
    install({ ...options(), nodes: step1.nodes, apply: true }),
  ).rejects.toThrow(/Lost Agent response/);
  const agents = store()
    .read()
    .state.nodes.filter((node) => node.type === 'question');
  expect(agents).toHaveLength(2);
  fetchImpl = original;
  writes.length = 0;
  await expect(
    install({ ...options(), nodes: step1.nodes, apply: true }),
  ).rejects.toThrow(/Unconnected Agent node/);
  expect(writes).toEqual([]);
});

it('runs the cloned standalone CLI over huabu-rfs and 3-step workflow with --nodes from a different cwd', async () => {
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const clone = join(workspace, 'standalone-kit');
  await cp(new URL('../', import.meta.url), clone, { recursive: true });
  const rfsEntry = new URL(
    '../../../packages/client-runtime/dist/rfs.js',
    import.meta.url,
  ).pathname;
  const env = {
    ...process.env,
    HUABU_RFS_URL: `${address}/rfs/c1`,
    AGENTLET_TOKEN: 'fixture-only',
    HUABU_RFS_ENTRY: rfsEntry,
    HUABU_THREAD_ID: 'thread-installer',
  };
  // Step 1: lay out Space content without passing --installer-node or --profile
  const step1 = JSON.parse(
    (
      await promisify(execFile)(
        process.execPath,
        [join(clone, 'scripts/install.mjs'), '--apply'],
        { cwd: workspace, env },
      )
    ).stdout,
  );
  expect(step1.transport).toBe('huabu-rfs');
  expect(step1.installerNode).toBe('node-installer');
  expect(step1.state).toBe('needs_configuration');
  expect(step1.coordinator).toBeNull();
  expect(step1.nodes?.configuration).toBeTruthy();

  // Step 2: user fills in minimal required configuration on the Space
  const configNodeId = step1.nodes.configuration;
  const configuration = {
    schemaVersion: 1,
    values: {
      codebasePath: '/projects/example',
      fixingProfileId: 'project-profile',
      coordinatorProfileId: '',
      coordinatorModel: 'chat-model',
      coordinatorThoughtLevel: 'low',
      fixingModel: 'coding-model',
      repository: '',
      worktreeRoot: '',
      developmentBaseRef: 'origin/main',
      pullRequestBase: 'main',
    },
    confirmedByUser: true,
  };
  store().writeNode(configNodeId, {
    ...store().readNode(configNodeId),
    content: configurationJson(configuration),
  });

  // Step 3: finalize installation passing --nodes from Step 1 conversation history
  const step3 = JSON.parse(
    (
      await promisify(execFile)(
        process.execPath,
        [
          join(clone, 'scripts/install.mjs'),
          '--nodes',
          JSON.stringify(step1.nodes),
          '--apply',
        ],
        { cwd: workspace, env },
      )
    ).stdout,
  );
  expect(step3.transport).toBe('huabu-rfs');
  expect(step3.state).toBe('ready');
  expect(step3.coordinator?.threadId).toBeTruthy();
  expect(step3.nodes?.coordinator).toBe(step3.coordinator.nodeId);
  expect(
    store()
      .read()
      .state.nodes.find((node) => node.id === step3.coordinator.nodeId).data
      .agentLaunchOverrides,
  ).toEqual({
    workingDirPath: configuration.values.codebasePath,
    model: 'chat-model',
    thoughtLevel: 'low',
  });
  expect(agentThreadService.invoke).not.toHaveBeenCalled();
  expect(agenetes.create).not.toHaveBeenCalled();
});

it('completes setup end-to-end via the HTML Setup Form actions (save-config + create-coordinator) and supports spawning replacement Coordinators', async () => {
  const step1 = await install({ ...options(), apply: true });
  const { setupView, configuration, coordinatorPrompt } = step1.nodes;

  // 1. Read initial runtime snapshot (config binding) & selectable external Profiles
  const runtimeRes = await app.inject({
    method: 'GET',
    url: `/api/interactive-views/c1/${setupView}/runtime`,
  });
  expect(runtimeRes.statusCode).toBe(200);
  const initialBinding = runtimeRes.json().data.config;
  expect(initialBinding.value.status).toBe('ready');
  expect(initialBinding.value.value.confirmedByUser).toBe(false);

  const invokeAction = async (actionId, input = {}) => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/interactive-views/c1/${setupView}/invoke`,
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ actionId, input }),
    });
    expect(res.statusCode).toBe(200);
    return res.json().result;
  };

  const profileList = await invokeAction('list-profiles');
  expect(profileList.profiles).toEqual([
    { id: 'project-profile', alias: 'Project coding Agent' },
  ]);

  // 2. Save confirmed configuration via save-config (data.replace via /invoke, also rejects invalid schema payloads)
  const badReplace = await app.inject({
    method: 'POST',
    url: `/api/interactive-views/c1/${setupView}/invoke`,
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify({
      actionId: 'save-config',
      input: {
        revision: initialBinding.revision,
        value: {
          schemaVersion: 1,
          values: { unknownKey: 'nope' },
          confirmedByUser: true,
        },
      },
    }),
  });
  expect(badReplace.statusCode).toBe(400);

  const confirmedConfig = {
    schemaVersion: 1,
    values: {
      codebasePath: '/projects/form-configured',
      fixingProfileId: 'project-profile',
      coordinatorProfileId: '',
      fixingModel: 'coding-model',
      fixingThoughtLevel: 'high',
      coordinatorModel: 'chat-model',
      coordinatorThoughtLevel: 'low',
      repository: 'octo/form-repo',
      worktreeRoot: '',
      developmentBaseRef: 'origin/main',
      pullRequestBase: 'main',
    },
    confirmedByUser: true,
  };
  const savedResult = await invokeAction('save-config', {
    revision: initialBinding.revision,
    value: confirmedConfig,
  });
  const savedRevision = savedResult.revision;
  expect(JSON.parse(store().readNode(configuration).content)).toEqual(
    confirmedConfig,
  );

  // 3. Inspect prompt Frame & existing Coordinators, then click "配置完成 · 生成新 Coordinator"
  const promptFrameRes = await invokeAction('inspect-prompt-frame');
  const promptFrame = promptFrameRes.nodes[0];
  expect(promptFrame.id).toBe(coordinatorPrompt);

  const existingBefore = await invokeAction('inspect-coordinators');
  expect(existingBefore.nodes).toEqual([]);

  const firstCreated = await invokeAction('create-coordinator', {
    profileId: 'project-profile',
    workingDirPath: '/projects/form-configured',
    model: confirmedConfig.values.coordinatorModel,
    thoughtLevel: confirmedConfig.values.coordinatorThoughtLevel,
    position: {
      x: promptFrame.absolutePosition.x,
      y: promptFrame.absolutePosition.y + promptFrame.size.height + 64,
    },
  });
  expect(firstCreated.nodeId).toBeTruthy();
  expect(firstCreated.threadId).toBeTruthy();
  expect(store().readNode(firstCreated.nodeId)).toMatchObject({
    label: 'Issue Tracker Coordinator',
    labelSource: 'user',
  });
  expect(
    store()
      .read()
      .state.nodes.find((node) => node.id === firstCreated.nodeId).data
      .agentLaunchOverrides,
  ).toEqual({
    workingDirPath: '/projects/form-configured',
    model: 'chat-model',
    thoughtLevel: 'low',
  });
  expect(
    store()
      .read()
      .state.edges.some(
        (edge) =>
          edge.source === coordinatorPrompt &&
          edge.target === firstCreated.nodeId,
      ),
  ).toBe(true);

  const coordinatorPromptMarkdown = await resolveSpacePrompt(
    'c1',
    firstCreated.nodeId,
  );
  expect(coordinatorPromptMarkdown.markdown).toContain(
    '# Issue Tracker Coordinator',
  );
  expect(coordinatorPromptMarkdown.markdown).toContain(
    '"codebasePath": "/projects/form-configured"',
  );

  // 4. Re-configure for a new codebasePath and spawn a second replacement Coordinator
  const updatedConfig = {
    ...confirmedConfig,
    values: {
      ...confirmedConfig.values,
      codebasePath: '/projects/second-repo',
    },
  };
  await invokeAction('save-config', {
    revision: savedRevision,
    value: updatedConfig,
  });

  const existingAfterFirst = await invokeAction('inspect-coordinators');
  expect(existingAfterFirst.nodes).toHaveLength(1);
  const firstMeasured = existingAfterFirst.nodes[0];

  const secondCreated = await invokeAction('create-coordinator', {
    profileId: 'project-profile',
    workingDirPath: '/projects/second-repo',
    position: {
      x: promptFrame.absolutePosition.x,
      y: firstMeasured.absolutePosition.y + firstMeasured.size.height + 48,
    },
  });
  expect(secondCreated.nodeId).not.toBe(firstCreated.nodeId);
  expect(store().readNode(secondCreated.nodeId)).toMatchObject({
    label: 'Issue Tracker Coordinator (2)',
    labelSource: 'user',
  });
  expect(
    store()
      .read()
      .state.nodes.find((node) => node.id === secondCreated.nodeId).data
      .agentLaunchOverrides,
  ).toEqual({ workingDirPath: '/projects/second-repo' });

  // Coordinator Agent self-retitling on topic drift must not overwrite user-created Coordinator titles
  const selfRetitle = await app.inject({
    method: 'PUT',
    url: `/rfs/c1/agent/${secondCreated.threadId}/title`,
    headers: {
      authorization: 'Bearer fixture-only',
      'content-type': 'application/json',
      'x-huabu-host-thread-id': secondCreated.threadId,
    },
    payload: JSON.stringify({ title: 'Frame 与节点标题语义缩放评估' }),
  });
  expect(selfRetitle.statusCode).toBe(200);
  expect(selfRetitle.json()).toMatchObject({
    updated: false,
    reason: 'user_title_protected',
    title: 'Issue Tracker Coordinator (2)',
  });
  expect(store().readNode(secondCreated.nodeId).label).toBe(
    'Issue Tracker Coordinator (2)',
  );

  // Preview via CLI installer also recognizes the form-configured Space as ready
  const preview = await install(options());
  expect(preview.state).toBe('ready');
  expect(preview.coordinator?.nodeId).toBe(secondCreated.nodeId);
  expect(agentThreadService.invoke).not.toHaveBeenCalled();
  expect(agenetes.create).not.toHaveBeenCalled();
});

it('previews over native HTTP with only the conversation-scoped credential', async () => {
  vi.stubEnv('HUABU_RFS_TOKEN', 'scoped-fixture');
  vi.stubEnv('AGENTLET_TOKEN', '');
  try {
    const scoped = options();
    delete scoped.token;
    const preview = await install(scoped);
    expect(preview.state).toBe('planned');
    expect(writes).toEqual([]);
    expect(requests.length).toBeGreaterThan(0);
    expect(
      requests.every(
        ({ headers }) => headers.Authorization === 'Bearer scoped-fixture',
      ),
    ).toBe(true);
  } finally {
    vi.unstubAllEnvs();
  }
});

it('previews through the huabu-rfs CLI with only the conversation-scoped credential', async () => {
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const rfsEntry = new URL(
    '../../../packages/client-runtime/dist/rfs.js',
    import.meta.url,
  ).pathname;
  const inherited = { ...process.env };
  delete inherited.AGENTLET_TOKEN;
  const result = JSON.parse(
    (
      await promisify(execFile)(
        process.execPath,
        [new URL('../scripts/install.mjs', import.meta.url).pathname],
        {
          cwd: workspace,
          env: {
            ...inherited,
            HUABU_RFS_URL: `${address}/rfs/c1`,
            HUABU_RFS_TOKEN: 'scoped-fixture',
            HUABU_RFS_ENTRY: rfsEntry,
            HUABU_THREAD_ID: 'thread-installer',
          },
        },
      )
    ).stdout,
  );
  expect(result.transport).toBe('huabu-rfs');
  expect(result.state).toBe('planned');
  expect(authorizations.length).toBeGreaterThan(0);
  expect(
    authorizations.every((value) => value === 'Bearer scoped-fixture'),
  ).toBe(true);
});
