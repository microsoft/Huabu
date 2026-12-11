#!/usr/bin/env node
// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { pathToFileURL } from 'node:url';

const execFileAsync = promisify(execFile);

const root = new URL('../', import.meta.url);
const commandTypes = [
  'CREATE_NODES',
  'MERGE_NODE_DATA',
  'SET_FRAME_LAYOUT',
  'CONNECT_NODES',
];
const queryTypes = ['INSPECT_NODES', 'INSPECT_EDGES'];

export function parseConfiguration(content) {
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    throw new Error(`Expected valid JSON configuration (${error.message})`);
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    parsed.schemaVersion !== 1 ||
    !parsed.values ||
    typeof parsed.values !== 'object' ||
    Array.isArray(parsed.values) ||
    typeof parsed.confirmedByUser !== 'boolean'
  ) {
    throw new Error(
      'Expected JSON configuration with schemaVersion: 1, values object, and boolean confirmedByUser',
    );
  }
  return parsed;
}

export async function loadKit() {
  const files = [
    'SKILL.md',
    'scripts/install.mjs',
    'assets/common-policy.md',
    'assets/coordinator-prompt.md',
    'assets/fixing-agent-preamble.md',
    'assets/issue-frame-layout.md',
    'assets/configuration.json',
    'assets/configuration-schema.json',
    'assets/setup-form.html',
  ].sort();
  const bytes = await Promise.all(
    files.map(async (file) => [
      file,
      await readFile(new URL(file, root), 'utf8'),
    ]),
  );
  const content = Object.fromEntries(bytes);
  return {
    content,
    configurationSchema: JSON.parse(
      content['assets/configuration-schema.json'],
    ),
  };
}

export function resolveConfigurationValues(rawValues = {}) {
  const clean = (val) =>
    typeof val === 'string' && val.trim() ? val.trim() : null;
  const codebasePath = clean(rawValues.codebasePath);
  const fixingProfileId = clean(rawValues.fixingProfileId);
  const coordinatorProfileId =
    clean(rawValues.coordinatorProfileId) ?? fixingProfileId;
  const repository = clean(rawValues.repository);
  const worktreeRoot =
    clean(rawValues.worktreeRoot) ??
    (codebasePath ? `${codebasePath.replace(/[\\/]+$/, '')}-worktrees` : null);
  const developmentBaseRef =
    clean(rawValues.developmentBaseRef) ?? 'origin/main';
  const pullRequestBase = clean(rawValues.pullRequestBase) ?? 'main';
  return {
    codebasePath,
    fixingProfileId,
    coordinatorProfileId,
    fixingModel: clean(rawValues.fixingModel),
    fixingThoughtLevel: clean(rawValues.fixingThoughtLevel),
    coordinatorModel: clean(rawValues.coordinatorModel),
    coordinatorThoughtLevel: clean(rawValues.coordinatorThoughtLevel),
    repository,
    worktreeRoot,
    developmentBaseRef,
    pullRequestBase,
  };
}

export function validateConfiguration(content, schema, profiles) {
  let config;
  try {
    config = parseConfiguration(content);
  } catch (error) {
    return [`INVALID configuration: ${error.message}`];
  }
  const topProps = schema.dataSchema?.properties ?? {};
  const fields = schema.fieldRules ?? {};
  const requiredFields = new Set(schema.requiredFields ?? []);
  const errors = [];
  if (
    Object.keys(config).some((key) => !Object.hasOwn(topProps, key)) ||
    Object.keys(config.values).some((key) => !Object.hasOwn(fields, key))
  ) {
    errors.push('INVALID unknown configuration field');
  }
  for (const [key, rule] of Object.entries(fields)) {
    const value = config.values[key];
    const isEmpty = value === null || value === undefined || value === '';
    if (isEmpty) {
      if (requiredFields.has(key)) errors.push(`REQUIRED ${key}`);
    } else if (
      typeof value !== 'string' ||
      value !== value.trim() ||
      value.length > (rule.maxLength ?? 4096) ||
      !new RegExp(rule.pattern).test(value)
    ) {
      errors.push(`INVALID ${key}: ${rule.description}`);
    }
  }
  const resolved = resolveConfigurationValues(config.values);
  for (const profileKey of ['coordinatorProfileId', 'fixingProfileId']) {
    const rawValue = config.values[profileKey];
    const checkId =
      profileKey === 'coordinatorProfileId'
        ? rawValue !== null && rawValue !== undefined && rawValue !== ''
          ? rawValue
          : null
        : resolved.fixingProfileId;
    if (
      typeof checkId === 'string' &&
      !profiles.some(
        (profile) => profile.id !== 'huabu' && profile.id === checkId,
      )
    ) {
      errors.push(`INVALID ${profileKey}: external Profile is not selectable`);
    }
  }
  for (const role of ['fixing', 'coordinator']) {
    const profile = profiles.find(
      ({ id }) => id === resolved[`${role}ProfileId`],
    );
    for (const [suffix, catalogueKey] of [
      ['Model', 'models'],
      ['ThoughtLevel', 'thoughtLevels'],
    ]) {
      const key = `${role}${suffix}`;
      const value = resolved[key];
      const catalogue = profile?.[catalogueKey];
      if (
        value &&
        Array.isArray(catalogue) &&
        catalogue.length > 0 &&
        !catalogue.some(({ id }) => id === value)
      ) {
        errors.push(`INVALID ${key}: not offered by the selected Profile`);
      }
    }
  }
  if (!config.confirmedByUser) errors.push('UNVERIFIED user confirmation');
  return errors;
}

export function extractConfigProfile(content) {
  try {
    const config = parseConfiguration(content);
    return (
      resolveConfigurationValues(config?.values).coordinatorProfileId ??
      undefined
    );
  } catch {
    return undefined;
  }
}

export function buildSetupInteractiveView({
  configurationId,
  coordinatorPromptId,
}) {
  return {
    bindings: [
      {
        bindingId: 'config',
        source: { kind: 'data-node', nodeId: configurationId },
        refresh: { onMount: true, onFocus: true },
      },
    ],
    actions: [
      {
        actionId: 'save-config',
        kind: 'data.replace',
        params: { bindingId: 'config' },
      },
      {
        actionId: 'refresh-config',
        kind: 'data.refresh',
        params: { bindingId: 'config' },
      },
      {
        actionId: 'list-profiles',
        kind: 'agent.list-profiles',
      },
      {
        actionId: 'inspect-prompt-frame',
        kind: 'space.inspect-nodes',
        params: { ids: [coordinatorPromptId] },
      },
      {
        actionId: 'inspect-coordinators',
        kind: 'space.inspect-nodes',
        params: {
          byType: ['question'],
          connectedTo: { id: coordinatorPromptId, depth: 1 },
        },
      },
      {
        actionId: 'create-coordinator',
        kind: 'agent.create',
        params: {
          start: false,
          label: 'Issue Tracker Coordinator',
          connectFromNodeIds: [coordinatorPromptId],
        },
      },
      {
        actionId: 'open-coordinator',
        kind: 'navigation.open-thread',
      },
    ],
  };
}

function specifications(kit) {
  const note = (role, parent, label, file, height) => ({
    role,
    parent,
    nodeType: 'note',
    data: { label, content: kit.content[`assets/${file}.md`] },
    position: { x: 28, y: 80 },
    size: { width: 440, height },
  });
  const frame = (role, label, x, y, width = 520, height = 400) => ({
    role,
    nodeType: 'frame',
    data: { label },
    position: { x, y },
    size: { width, height },
  });
  return [
    frame('common', 'prompt: issue tracking common', 0, 0),
    frame('coordinatorPrompt', 'prompt: issue tracking coordinator', 600, 0),
    frame('fixingSkill', 'skill: issue fixing', 0, 620),
    frame(
      'configurationFrame',
      'prompt: issue tracking configuration',
      1200,
      0,
      540,
      320,
    ),
    frame('issues', 'Issues', 1840, 0),
    note(
      'policy',
      'common',
      'Issue Tracker Common Instructions',
      'common-policy',
      200,
    ),
    note('layout', 'common', 'Issue Frame Layout', 'issue-frame-layout', 200),
    note(
      'coordinatorInstructions',
      'coordinatorPrompt',
      'Coordinator Instructions',
      'coordinator-prompt',
      400,
    ),
    note(
      'safety',
      'fixingSkill',
      'Fixing Agent Safety Contract',
      'fixing-agent-preamble',
      300,
    ),
    {
      role: 'configuration',
      parent: 'configurationFrame',
      nodeType: 'data',
      data: {
        label: 'Issue Tracker Configuration',
        dataSchema: kit.configurationSchema.dataSchema,
        content: kit.content['assets/configuration.json'],
      },
      position: { x: 28, y: 80 },
      size: { width: 460, height: 220 },
    },
    {
      role: 'setupView',
      deferredRoot: true,
      nodeType: 'web',
      data: {
        label: 'Issue Tracker Setup',
        viewKey: 'issue-tracker-setup',
      },
      position: { x: 1200, y: 440 },
      size: { width: 540, height: 680 },
    },
  ];
}

function assertGeometry(nodes, nodeMap) {
  const owned = Object.values(nodeMap)
    .filter(Boolean)
    .map((nodeId) => nodes.find((node) => node.id === nodeId))
    .filter(Boolean);
  for (const node of owned) {
    const parent = owned.find(
      (candidate) => candidate.id === node.parentFrame?.id,
    );
    if (
      !node.size ||
      !node.absolutePosition ||
      (parent &&
        (node.position.x < 0 ||
          node.position.y < 0 ||
          node.position.x + node.size.width > parent.size.width + 1 ||
          node.position.y + node.size.height > parent.size.height + 1))
    ) {
      throw new Error(
        `Invalid containment/geometry: ${JSON.stringify({
          node: {
            id: node.id,
            label: node.label,
            position: node.position,
            size: node.size,
          },
          parent: parent && { id: parent.id, size: parent.size },
        })}`,
      );
    }
  }
  for (let i = 0; i < owned.length; i++) {
    for (const b of owned.slice(i + 1)) {
      const a = owned[i];
      if (a.parentFrame?.id !== b.parentFrame?.id) continue;
      if (
        a.absolutePosition.x < b.absolutePosition.x + b.size.width - 1 &&
        b.absolutePosition.x < a.absolutePosition.x + a.size.width - 1 &&
        a.absolutePosition.y < b.absolutePosition.y + b.size.height - 1 &&
        b.absolutePosition.y < a.absolutePosition.y + a.size.height - 1
      ) {
        throw new Error(`Overlapping installed nodes: ${a.id}, ${b.id}`);
      }
    }
  }
}

function resolveSetupState(current, specs, installerNodeId, passedNodes) {
  const frameSpecs = specs.filter(({ nodeType }) => nodeType === 'frame');
  if (passedNodes !== undefined) {
    if (
      !passedNodes ||
      typeof passedNodes !== 'object' ||
      Array.isArray(passedNodes)
    ) {
      throw new Error('Invalid --nodes state; expected a JSON object');
    }
    const required = [
      'common',
      'coordinatorPrompt',
      'fixingSkill',
      'configurationFrame',
      'issues',
      'configuration',
    ];
    for (const role of required) {
      const expectedType = role === 'configuration' ? 'data' : 'frame';
      const node = current.nodes.find(({ id }) => id === passedNodes[role]);
      if (!node || node.type !== expectedType) {
        throw new Error(`Missing or changed setup node for ${role}`);
      }
    }
    if (passedNodes.setupView !== undefined) {
      const viewNode = current.nodes.find(
        ({ id }) => id === passedNodes.setupView,
      );
      if (!viewNode || viewNode.type !== 'web') {
        throw new Error('Missing or changed setup node for setupView');
      }
    }
    const configNode = current.nodes.find(
      ({ id }) => id === passedNodes.configuration,
    );
    if (configNode.parentFrame?.id !== passedNodes.configurationFrame) {
      throw new Error(
        'Issue Tracker Configuration Data Node is outside its configuration Frame',
      );
    }
    const nodeMap = { ...passedNodes };
    return resolveCoordinatorForSetup(current, nodeMap, installerNodeId);
  }

  const foundFrames = Object.fromEntries(
    frameSpecs.map(({ role, data }) => [
      role,
      current.nodes.filter(
        (node) => node.type === 'frame' && node.label === data.label,
      ),
    ]),
  );
  const totalMatchedFrames = Object.values(foundFrames).reduce(
    (sum, list) => sum + list.length,
    0,
  );
  if (totalMatchedFrames === 0) {
    if (
      current.nodes.some(({ id }) => id !== installerNodeId) ||
      current.edges.length > 0
    ) {
      throw new Error('Non-empty Space; refusing overlay installation');
    }
    return null;
  }
  if (Object.values(foundFrames).some((list) => list.length !== 1)) {
    throw new Error(
      'Incomplete or ambiguous Issue Tracker Frames on Space; inspect existing nodes before retrying',
    );
  }
  const nodeMap = Object.fromEntries(
    Object.entries(foundFrames).map(([role, [node]]) => [role, node.id]),
  );
  for (const spec of specs.filter(({ nodeType }) => nodeType !== 'frame')) {
    const matches = current.nodes.filter(
      (node) =>
        node.type === spec.nodeType &&
        node.label === spec.data.label &&
        (spec.parent ? node.parentFrame?.id === nodeMap[spec.parent] : true),
    );
    if (spec.role === 'configuration' && matches.length !== 1) {
      throw new Error(
        'Missing or ambiguous Issue Tracker Configuration Data Node inside configuration Frame',
      );
    }
    if (matches.length === 1) nodeMap[spec.role] = matches[0].id;
  }
  return resolveCoordinatorForSetup(current, nodeMap, installerNodeId);
}

function resolveCoordinatorForSetup(current, nodeMap, installerNodeId) {
  const promptId = nodeMap.coordinatorPrompt;
  const connectedAgents = current.edges
    .map((edge) =>
      edge.source === promptId
        ? edge.target
        : edge.target === promptId
          ? edge.source
          : null,
    )
    .filter(Boolean)
    .map((id) => current.nodes.find((node) => node.id === id))
    .filter(
      (node) =>
        node &&
        node.id !== installerNodeId &&
        node.type === 'question' &&
        node.threadId,
    );
  const uniqueAgents = [
    ...new Map(connectedAgents.map((node) => [node.id, node])).values(),
  ];
  let coordinatorNode = uniqueAgents.at(-1);
  if (!coordinatorNode && typeof nodeMap.coordinator === 'string') {
    const candidate = current.nodes.find(
      (node) =>
        node.id === nodeMap.coordinator &&
        node.id !== installerNodeId &&
        node.type === 'question' &&
        node.threadId,
    );
    if (!candidate) {
      throw new Error('Recorded Coordinator node no longer exists on Space');
    }
    coordinatorNode = candidate;
  }
  if (!coordinatorNode) {
    const strayAgent = current.nodes.find(
      (node) =>
        node.id !== installerNodeId &&
        node.type === 'question' &&
        !node.parentFrame,
    );
    if (strayAgent) {
      throw new Error(
        `Unconnected Agent node (${strayAgent.id}) found on Space; inspect state before creating another Coordinator`,
      );
    }
  }
  if (coordinatorNode) {
    nodeMap.coordinator = coordinatorNode.id;
  }
  return {
    nodeMap,
    coordinator: coordinatorNode
      ? { nodeId: coordinatorNode.id, threadId: coordinatorNode.threadId }
      : null,
    coordinatorConnected: uniqueAgents.length >= 1,
  };
}

export async function install({
  baseUrl = process.env.HUABU_RFS_URL,
  // The conversation-scoped credential Huabu injects; the device bearer is
  // the fallback for older agent environments.
  token = process.env.HUABU_RFS_TOKEN?.trim() || process.env.AGENTLET_TOKEN,
  rfsEntry = process.env.HUABU_RFS_ENTRY,
  threadId = process.env.HUABU_THREAD_ID,
  installerNode,
  nodes: passedNodes,
  profile,
  apply = false,
  fetchImpl,
}) {
  if (!baseUrl || !token) {
    throw new Error(
      'Require HUABU_RFS_URL and HUABU_RFS_TOKEN (or the legacy AGENTLET_TOKEN)',
    );
  }
  if (profile === 'huabu') {
    throw new Error('Coordinator Profile must be an external Profile');
  }
  const base = new URL(baseUrl);
  if (
    !['http:', 'https:'].includes(base.protocol) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  ) {
    throw new Error('Invalid RFS base URL');
  }
  const useCli = Boolean(rfsEntry && !fetchImpl);
  const httpFetch = fetchImpl ?? fetch;
  let cliModule;
  const runCli = async (args, { correlate = false } = {}) => {
    // Both paths use the same resolved credential.
    const env = {
      ...process.env,
      HUABU_RFS_URL: baseUrl,
      HUABU_RFS_TOKEN: token,
    };
    delete env.AGENTLET_TOKEN;
    if (!correlate) delete env.HUABU_THREAD_ID;
    cliModule ??= await import(pathToFileURL(rfsEntry).href).catch(() => null);
    if (typeof cliModule?.runRfs === 'function') {
      const { PassThrough, Writable } = await import('node:stream');
      const stdoutChunks = [];
      const stderrChunks = [];
      const stdin = new PassThrough();
      stdin.end();
      const stdout = new Writable({
        write(chunk, _encoding, callback) {
          stdoutChunks.push(Buffer.from(chunk));
          callback();
        },
      });
      const stderr = new Writable({
        write(chunk, _encoding, callback) {
          stderrChunks.push(Buffer.from(chunk));
          callback();
        },
      });
      const code = await cliModule.runRfs(args, {
        env,
        stdin,
        stdout,
        stderr,
        signal: AbortSignal.timeout(30_000),
      });
      const out = Buffer.concat(stdoutChunks).toString('utf8');
      const err = Buffer.concat(stderrChunks).toString('utf8');
      if (code !== 0) {
        throw new Error(
          `huabu-rfs ${args[0] ?? ''} failed: ${(err || out).trim()}`,
        );
      }
      return out;
    }
    const { stdout } = await execFileAsync(
      process.execPath,
      [rfsEntry, ...args],
      {
        env,
        maxBuffer: 16 * 1024 * 1024,
        timeout: 30_000,
      },
    );
    return stdout;
  };
  const request = async (path, body, extraHeaders = {}) => {
    const response = await httpFetch(
      `${base.href.replace(/\/$/, '')}/${path}`,
      {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...extraHeaders,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      },
    );
    if (!response.ok) {
      throw new Error(
        `RFS ${path.split('/')[0]} failed (${response.status}); inspect state before retrying`,
      );
    }
    return response;
  };
  const json = async (path, body, headers) =>
    (await request(path, body, headers)).json();
  const query = async (type) => {
    const response = useCli
      ? JSON.parse(
          await runCli([
            'query',
            '--json',
            JSON.stringify({ type, limit: 200 }),
          ]),
        )
      : await json('query', { type, limit: 200 });
    const result = response.result;
    const items = type === 'INSPECT_NODES' ? result?.nodes : result?.edges;
    if (
      response.type !== type ||
      !Array.isArray(items) ||
      result.truncated !== false ||
      result.count !== items.length ||
      result.total !== items.length
    ) {
      throw new Error(
        `Incomplete ${type} inventory; cannot prove blankness/ownership`,
      );
    }
    return items;
  };
  const inventory = async () => {
    const [nodes, edges] = await Promise.all([
      query('INSPECT_NODES'),
      query('INSPECT_EDGES'),
    ]);
    return { nodes, edges };
  };
  const download = async (node) => {
    if (
      typeof node?.id !== 'string' ||
      node.id.length === 0 ||
      node.id.includes('/') ||
      node.id.includes('..')
    ) {
      throw new Error('Missing/invalid canonical node id');
    }
    let sidecar;
    let revision;
    if (useCli) {
      const dir = await mkdtemp(join(tmpdir(), 'issue-tracker-dl-'));
      try {
        const out = join(dir, 'node.md');
        const stdout = await runCli(['download', '--output', out, node.id]);
        const events = stdout
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line));
        const completed = events.find(
          (entry) => entry.event === 'download_completed',
        );
        revision = completed?.revision;
        sidecar = await readFile(out, 'utf8');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    } else {
      const response = await request(`download/${encodeURIComponent(node.id)}`);
      sidecar = await response.text();
      revision = response.headers.get('etag')?.replace(/^"|"$/g, '');
    }
    const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(sidecar);
    if (!match || !revision) throw new Error('Node sidecar/revision missing');
    return { content: sidecar.slice(match[0].length), revision };
  };
  const uploadHtml = async (filename, htmlContent) => {
    let uploaded;
    if (useCli) {
      const dir = await mkdtemp(join(tmpdir(), 'issue-tracker-up-'));
      try {
        const filePath = join(dir, filename);
        await writeFile(filePath, htmlContent, 'utf8');
        const stdout = await runCli(['upload', '--file', filePath, filename]);
        const lines = stdout.trim().split('\n').filter(Boolean);
        uploaded = JSON.parse(lines.at(-1) ?? '{}');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    } else {
      const response = await httpFetch(
        `${base.href.replace(/\/$/, '')}/upload/${encodeURIComponent(filename)}`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/octet-stream',
          },
          body: Buffer.from(htmlContent, 'utf8'),
          redirect: 'error',
          signal: AbortSignal.timeout(30_000),
        },
      );
      if (!response.ok) {
        throw new Error(
          `RFS upload failed (${response.status}); inspect state before retrying`,
        );
      }
      uploaded = await response.json();
    }
    if (typeof uploaded?.id !== 'string' || !uploaded.id.endsWith('.html')) {
      throw new Error('Missing uploaded HTML artifact id');
    }
    return uploaded.id;
  };
  const executeCommands = async (commands) => {
    let result;
    if (useCli) {
      const dir = await mkdtemp(join(tmpdir(), 'issue-tracker-exec-'));
      try {
        const payloadPath = join(dir, 'commands.json');
        await writeFile(payloadPath, JSON.stringify({ commands }));
        result = JSON.parse(
          await runCli(['execute', '--json-file', payloadPath], {
            correlate: true,
          }),
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    } else {
      result = await json('execute', { commands });
    }
    if (
      result.results?.length !== commands.length ||
      result.results.some((entry) => entry.applied !== true) ||
      result.conflicts?.length
    ) {
      throw new Error(
        `Rejected Space command (${commands.map(({ type }) => type).join(', ')}); inspect actual Space state before retrying`,
      );
    }
    return result.results;
  };
  const listProfiles = async () =>
    useCli
      ? JSON.parse(await runCli(['agent', 'profiles']))
      : json('agent/profiles');
  const createCoordinator = async (profileId, position, launchOverrides) =>
    useCli
      ? JSON.parse(
          await runCli(
            [
              'agent',
              'create',
              '--no-start',
              '--json',
              JSON.stringify({ profileId, position, ...launchOverrides }),
            ],
            { correlate: false },
          ),
        )
      : json(
          'agent',
          { profileId, position, ...launchOverrides },
          { 'X-Huabu-Agent-Start': 'false' },
        );

  const checkCapabilities = async () =>
    useCli
      ? (() =>
          runCli(['execute', '--help']).then((stdout) =>
            JSON.parse(stdout.split('\nLive operation contract\n')[1] ?? '{}'),
          ))()
      : json('capabilities');

  const kit = await loadKit();
  const capabilities = await checkCapabilities();
  if (
    capabilities.protocolVersion !== 2 ||
    !capabilities.permissions?.read ||
    (apply && !capabilities.permissions?.write) ||
    !commandTypes.every((type) => capabilities.commandTypes?.includes(type)) ||
    !queryTypes.every((type) => capabilities.queryTypes?.includes(type))
  ) {
    throw new Error(
      'Unsupported RFS capabilities; load the authenticated root guide',
    );
  }
  const catalogue = await listProfiles();
  const profiles = catalogue.profiles;
  if (!Array.isArray(profiles)) {
    throw new Error('Could not load available Agent Profiles');
  }
  if (profile && !profiles.some(({ id }) => id !== 'huabu' && id === profile)) {
    throw new Error('Coordinator Profile is not selectable');
  }
  const specs = specifications(kit);
  let current = await inventory();
  const resolvedInstallerNode =
    installerNode ||
    (threadId
      ? current.nodes.find(
          (node) => node.type === 'question' && node.threadId === threadId,
        )?.id
      : undefined);
  const installer = current.nodes.find(
    ({ id }) => id === resolvedInstallerNode,
  );
  if (installer?.type !== 'question' || !installer.threadId) {
    throw new Error(
      'Installer must be an existing Agent Node with a thread (set HUABU_THREAD_ID or pass --installer-node)',
    );
  }

  let setup = resolveSetupState(
    current,
    specs,
    resolvedInstallerNode,
    passedNodes,
  );
  const configNode = setup
    ? current.nodes.find(({ id }) => id === setup.nodeMap.configuration)
    : null;
  const configuration = configNode
    ? await download(configNode)
    : { content: kit.content['assets/configuration.json'] };
  const errors = validateConfiguration(
    configuration.content,
    kit.configurationSchema,
    profiles,
  );
  const configuredProfile = extractConfigProfile(configuration.content);
  if (profile && configuredProfile && configuredProfile !== profile) {
    errors.push(
      `INVALID coordinatorProfileId: conflicts with --profile ${profile}`,
    );
  }
  const effectiveProfile =
    profile || (!errors.length ? configuredProfile : undefined);
  const canCreateCoordinator = Boolean(
    !errors.length &&
    effectiveProfile &&
    profiles.some(({ id }) => id !== 'huabu' && id === effectiveProfile),
  );

  if (!apply) {
    return {
      mode: 'preview',
      transport: useCli ? 'huabu-rfs' : 'http',
      installerNode: resolvedInstallerNode,
      resume: Boolean(setup),
      state: setup
        ? setup.coordinator && setup.coordinatorConnected && !errors.length
          ? 'ready'
          : 'needs_configuration'
        : 'planned',
      configurationState: errors.length ? 'needs_configuration' : 'valid',
      configuration: errors,
      availableProfiles: profiles.filter(({ id }) => id !== 'huabu'),
      nodes: setup?.nodeMap ?? null,
      coordinator: setup?.coordinator ?? null,
      create: setup
        ? canCreateCoordinator && !setup.coordinator
          ? ['coordinator']
          : []
        : [
            ...specs.map(({ role }) => role),
            ...(canCreateCoordinator ? ['coordinator'] : []),
          ],
      activation:
        'instruction titles are final; Coordinator creation requires valid confirmed configuration',
    };
  }

  if (!setup) {
    const origin = {
      x: installer.absolutePosition.x + installer.size.width + 120,
      y: installer.absolutePosition.y,
    };
    const artifactId = await uploadHtml(
      'setup-form.html',
      kit.content['assets/setup-form.html'],
    );
    const rootSpecs = specs.filter(
      ({ parent, deferredRoot }) => !parent && !deferredRoot,
    );
    const [rootCreated] = await executeCommands([
      {
        type: 'CREATE_NODES',
        nodes: rootSpecs.map(({ nodeType, data, position, size }) => ({
          nodeType,
          data,
          ...(size ? { size } : {}),
          position: {
            x: origin.x + position.x,
            y: origin.y + position.y,
          },
        })),
      },
    ]);
    const nodeMap = {};
    rootSpecs.forEach(({ role }, index) => {
      const nodeId = rootCreated.nodes?.[index]?.nodeId;
      if (!nodeId) throw new Error(`Missing created identity for ${role}`);
      nodeMap[role] = nodeId;
    });

    const childSpecs = specs.filter(({ parent }) => Boolean(parent));
    const [childrenCreated] = await executeCommands([
      {
        type: 'CREATE_NODES',
        nodes: childSpecs.map(({ parent, nodeType, data, position, size }) => ({
          nodeType,
          data,
          position,
          ...(size ? { size } : {}),
          parentId: nodeMap[parent],
        })),
      },
      ...[
        'common',
        'coordinatorPrompt',
        'fixingSkill',
        'configurationFrame',
      ].map((role) => ({
        type: 'SET_FRAME_LAYOUT',
        frameId: nodeMap[role],
        mode: 'column',
        sizing: 'hug',
      })),
    ]);
    childSpecs.forEach(({ role }, index) => {
      const nodeId = childrenCreated.nodes?.[index]?.nodeId;
      if (!nodeId) throw new Error(`Missing created identity for ${role}`);
      nodeMap[role] = nodeId;
    });

    const deferredSpecs = specs.filter(({ deferredRoot }) =>
      Boolean(deferredRoot),
    );
    const [deferredCreated] = await executeCommands([
      {
        type: 'CREATE_NODES',
        nodes: deferredSpecs.map(({ nodeType, data, position, size }) => ({
          nodeType,
          data: {
            ...data,
            src: artifactId,
            interactiveView: buildSetupInteractiveView({
              configurationId: nodeMap.configuration,
              coordinatorPromptId: nodeMap.coordinatorPrompt,
            }),
          },
          ...(size ? { size } : {}),
          position: {
            x: origin.x + position.x,
            y: origin.y + position.y,
          },
        })),
      },
    ]);
    deferredSpecs.forEach(({ role }, index) => {
      const nodeId = deferredCreated.nodes?.[index]?.nodeId;
      if (!nodeId) throw new Error(`Missing created identity for ${role}`);
      nodeMap[role] = nodeId;
    });

    current = await inventory();
    assertGeometry(current.nodes, nodeMap);
    setup = { nodeMap, coordinator: null, coordinatorConnected: false };
  }

  const latestConfig = await download(
    current.nodes.find(({ id }) => id === setup.nodeMap.configuration),
  );
  const validation = validateConfiguration(
    latestConfig.content,
    kit.configurationSchema,
    profiles,
  );
  const latestConfiguredProfile = extractConfigProfile(latestConfig.content);
  if (
    profile &&
    latestConfiguredProfile &&
    latestConfiguredProfile !== profile
  ) {
    validation.push(
      `INVALID coordinatorProfileId: conflicts with --profile ${profile}`,
    );
  }
  const targetProfile =
    profile || (!validation.length ? latestConfiguredProfile : undefined);

  let coordinator = setup.coordinator;
  let coordinatorConnected = setup.coordinatorConnected;
  if (
    !validation.length &&
    !coordinator &&
    targetProfile &&
    profiles.some(({ id }) => id !== 'huabu' && id === targetProfile)
  ) {
    const promptNode = current.nodes.find(
      ({ id }) => id === setup.nodeMap.coordinatorPrompt,
    );
    const { codebasePath, coordinatorModel, coordinatorThoughtLevel } =
      resolveConfigurationValues(
        parseConfiguration(latestConfig.content).values,
      );
    const created = await createCoordinator(
      targetProfile,
      {
        x: promptNode.absolutePosition.x,
        y: promptNode.absolutePosition.y + promptNode.size.height + 64,
      },
      {
        workingDirPath: codebasePath,
        ...(coordinatorModel ? { model: coordinatorModel } : {}),
        ...(coordinatorThoughtLevel
          ? { thoughtLevel: coordinatorThoughtLevel }
          : {}),
      },
    );
    if (
      !created.nodeId ||
      !created.threadId ||
      created.profileId !== targetProfile
    ) {
      throw new Error('Missing/mismatched Coordinator creation identity');
    }
    coordinator = { nodeId: created.nodeId, threadId: created.threadId };
    setup.nodeMap.coordinator = created.nodeId;
    current = await inventory();
  }

  const ready = Boolean(!validation.length && coordinator);
  const finalizeCommands = [];

  if (ready) {
    const coordNode = current.nodes.find(({ id }) => id === coordinator.nodeId);
    if (coordNode?.label !== 'Issue Tracker Coordinator') {
      finalizeCommands.push({
        type: 'MERGE_NODE_DATA',
        patches: [
          {
            nodeId: coordinator.nodeId,
            patch: { label: 'Issue Tracker Coordinator' },
          },
        ],
      });
    }
    if (!coordinatorConnected) {
      finalizeCommands.push({
        type: 'CONNECT_NODES',
        edges: [
          {
            source: setup.nodeMap.coordinatorPrompt,
            target: coordinator.nodeId,
          },
        ],
      });
      coordinatorConnected = true;
    }
  }
  if (finalizeCommands.length > 0) {
    await executeCommands(finalizeCommands);
  }
  current = await inventory();
  assertGeometry(current.nodes, setup.nodeMap);

  const state =
    !validation.length && coordinator && coordinatorConnected
      ? 'ready'
      : 'needs_configuration';
  return {
    mode: 'installed',
    transport: useCli ? 'huabu-rfs' : 'http',
    installerNode: resolvedInstallerNode,
    state,
    configuration: validation,
    availableProfiles: profiles.filter(({ id }) => id !== 'huabu'),
    nodes: setup.nodeMap,
    coordinator,
    activation: coordinator
      ? 'none; Coordinator stays idle until its first user message'
      : 'deferred; complete Issue Tracker Setup on the canvas (or edit Issue Tracker Configuration and rerun with --apply) to create the Coordinator',
  };
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  const { values } = parseArgs({
    options: {
      'installer-node': { type: 'string' },
      nodes: { type: 'string' },
      profile: { type: 'string' },
      apply: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help) {
    console.log(
      'Usage: node install.mjs [--installer-node NODE_ID] [--nodes JSON] [--profile PROFILE_ID] [--apply]\nPreview is read-only. Uses HUABU_RFS_ENTRY when present, with HUABU_RFS_URL, HUABU_RFS_TOKEN (or legacy AGENTLET_TOKEN) and optional HUABU_THREAD_ID. Read SKILL.md first.',
    );
  } else {
    try {
      const parsedNodes = values.nodes ? JSON.parse(values.nodes) : undefined;
      console.log(
        JSON.stringify(
          await install({
            installerNode: values['installer-node'],
            nodes: parsedNodes,
            profile: values.profile,
            apply: values.apply,
          }),
          null,
          2,
        ),
      );
    } catch (error) {
      console.error(`Issue Tracker installation stopped: ${error.message}`);
      process.exitCode = 1;
    }
  }
}
