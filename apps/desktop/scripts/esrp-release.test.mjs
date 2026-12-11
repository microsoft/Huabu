// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import YAML from 'yaml';
import {
  assertExpectedPublisher,
  createMacMetadata,
  refreshInstallerMetadata,
} from './esrp-release.mjs';
import {
  assertTrustedTagCommit,
  prepareRelease,
} from './esrp-release-source.mjs';

const pipeline = YAML.parse(
  await readFile(
    new URL('../../../azure-pipelines.yml', import.meta.url),
    'utf8',
  ),
);
const windows = pipeline.stages
  .find(({ stage }) => stage === 'BuildMac')
  .jobs.find((job) => job.job === 'Windows');

test('macOS remains enabled by default and can be skipped for Windows signing validation', () => {
  assert.deepEqual(
    pipeline.parameters.find(({ name }) => name === 'buildMacOS'),
    {
      name: 'buildMacOS',
      displayName: 'Build macOS alongside Windows',
      type: 'boolean',
      default: true,
    },
  );
  assert.equal(
    pipeline.stages[0].jobs.find(({ job }) => job === 'BuildMac').condition,
    'and(succeeded(), ${{ parameters.buildMacOS }})',
  );
  assert.equal(windows.condition, undefined);
});

async function fixture(t) {
  const output = await mkdtemp(path.join(os.tmpdir(), 'huabu-installer-test-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const version = '1.2.3';
  const name = `Huabu-Setup-${version}.exe`;
  const installer = path.join(output, name);
  await writeFile(installer, randomBytes(128 * 1024));
  const metadata = {
    version,
    files: [
      {
        url: name,
        sha512: 'before-signing',
        size: 1,
        isAdminRightsRequired: true,
      },
    ],
    path: name,
    sha512: 'before-signing',
    releaseDate: '2026-10-19T00:00:00.000Z',
    releaseNotes: 'Preserve release notes',
  };
  const metadataFile = path.join(output, 'latest.yml');
  await writeFile(metadataFile, YAML.stringify(metadata));
  return { output, version, installer, metadata, metadataFile };
}

test('refresh replaces pre-sign hashes and blockmap while preserving release fields and installer bytes', async (t) => {
  const { output, version, installer, metadata, metadataFile } =
    await fixture(t);
  const app = path.join(output, 'win-unpacked', 'Huabu.exe');
  await mkdir(path.dirname(app));
  await writeFile(app, 'unchanged application');
  await refreshInstallerMetadata(output, version);
  const beforeMap = await readFile(`${installer}.blockmap`);
  await appendFile(installer, 'simulated appended Authenticode bytes');
  const bytes = await readFile(installer);
  await refreshInstallerMetadata(output, version);
  const updated = YAML.parse(await readFile(metadataFile, 'utf8'));
  const sha512 = createHash('sha512').update(bytes).digest('base64');
  assert.deepEqual(updated, {
    ...metadata,
    sha512,
    files: [{ ...metadata.files[0], sha512, size: bytes.length }],
  });
  assert.deepEqual(await readFile(installer), bytes);
  assert.equal(await readFile(app, 'utf8'), 'unchanged application');
  const mapBytes = await readFile(`${installer}.blockmap`);
  assert.notDeepEqual(mapBytes, beforeMap);
  const map = JSON.parse(gunzipSync(mapBytes));
  assert.equal(map.version, '2');
  assert.equal(map.files.length, 1);
  assert.equal(map.files[0].offset, 0);
  assert.equal(map.files[0].sizes.length, map.files[0].checksums.length);
  assert.equal(
    map.files[0].sizes.reduce((sum, size) => sum + size, 0),
    bytes.length,
  );
  await refreshInstallerMetadata(output, version);
  assert.deepEqual(await readFile(`${installer}.blockmap`), mapBytes);
});

const builder = YAML.parse(
  await readFile(new URL('../electron-builder.yml', import.meta.url), 'utf8'),
);

test('the packaged app accepts updates only from its configured publisher', async (t) => {
  assert.deepEqual(builder.publish.publisherName, ['Microsoft Corporation']);
  const output = await mkdtemp(path.join(os.tmpdir(), 'huabu-publisher-test-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const resources = path.join(output, 'win-unpacked', 'resources');
  await mkdir(resources, { recursive: true });
  const configure = (publisherName) =>
    writeFile(
      path.join(resources, 'app-update.yml'),
      YAML.stringify({ provider: 'github', publisherName }),
    );
  const microsoft =
    'CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US';

  await configure(builder.publish.publisherName);
  await assertExpectedPublisher(output, microsoft);
  for (const subject of [
    'CN=Contoso Ltd, O=Contoso Ltd, C=US',
    // The name appearing anywhere but the common name is not a match.
    'CN=Attacker, O=Microsoft Corporation, C=US',
    'CN=Microsoft Corporation Ltd, O=Microsoft Corporation, C=US',
    '',
  ])
    await assert.rejects(assertExpectedPublisher(output, subject));

  // A full distinguished name must match on every part it states.
  await configure('CN=Microsoft Corporation, O=Microsoft Corporation');
  await assertExpectedPublisher(output, microsoft);
  await assert.rejects(
    assertExpectedPublisher(
      output,
      'CN=Microsoft Corporation, O=Someone Else, C=US',
    ),
  );

  // An app that names no publisher would skip the check on every update.
  for (const missing of [undefined, [], [42]]) {
    await configure(missing);
    await assert.rejects(assertExpectedPublisher(output, microsoft));
  }
  await rm(path.join(resources, 'app-update.yml'));
  await assert.rejects(assertExpectedPublisher(output, microsoft));
});

test('the pipeline hands the installer signer to the publisher check', () => {
  const step = windows.steps.find(
    (step) =>
      step.displayName ===
      'Verify installer signature and refresh update metadata',
  );
  assert.match(
    step.pwsh,
    /esrp-release\.mjs \$output \$signature\.SignerCertificate\.Subject\r?\n/,
  );
});

test('refresh rejects mismatched release assets without rewriting metadata', async (t) => {
  for (const scenario of [
    'version',
    'path',
    'url',
    'multiple-files',
    'web-package',
    'embedded-blockmap',
    'missing-installer',
  ]) {
    await t.test(scenario, async (t) => {
      const { output, version, installer, metadata, metadataFile } =
        await fixture(t);
      if (scenario === 'version') metadata.version = '9.9.9';
      if (scenario === 'path') metadata.path = 'unexpected.exe';
      if (scenario === 'url') metadata.files[0].url = '../unexpected.exe';
      if (scenario === 'multiple-files')
        metadata.files.push({ ...metadata.files[0] });
      if (scenario === 'web-package') metadata.packages = {};
      if (scenario === 'embedded-blockmap') metadata.files[0].blockMapSize = 1;
      if (scenario === 'missing-installer') await rm(installer);
      const original = YAML.stringify(metadata);
      await writeFile(metadataFile, original);
      await assert.rejects(refreshInstallerMetadata(output, version));
      assert.equal(await readFile(metadataFile, 'utf8'), original);
    });
  }
});

test('pipeline signs only the exact final installer using the six original variables', () => {
  const buildIndex = windows.steps.findIndex(
    (step) => step.displayName === 'Build desktop installer',
  );
  const signIndex = windows.steps.findIndex(
    (step) => step.task === 'EsrpCodeSigning@6',
  );
  const refreshIndex = windows.steps.findIndex((step) =>
    step.pwsh?.includes('node .\\apps\\desktop\\scripts\\esrp-release.mjs'),
  );
  const publishIndex = windows.steps.findIndex(
    (step) => step.task === 'PublishPipelineArtifact@1',
  );
  assert.ok(
    buildIndex >= 0 &&
      buildIndex < signIndex &&
      signIndex < refreshIndex &&
      refreshIndex < publishIndex,
  );
  assert.match(
    windows.steps[buildIndex].pwsh,
    /pnpm run build:desktop:win\r?\n/,
  );
  assert.equal(
    windows.steps.filter((step) => step.task?.startsWith('EsrpCodeSigning@'))
      .length,
    1,
  );
  const { inputs } = windows.steps[signIndex];
  assert.equal(
    inputs.FolderPath,
    '$(Build.SourcesDirectory)/../huabu-electron-out',
  );
  assert.equal(inputs.Pattern, '$(WindowsInstallerName)');
  assert.equal(inputs.UseMinimatch, true);
  assert.equal(inputs.useMsiAuthentication, true);
  for (const [input, variable] of Object.entries({
    ConnectedServiceName: 'CodeSignConnectedServiceName',
    AppRegistrationClientId: 'CodeSignAppRegistrationClientId',
    AppRegistrationTenantId: 'CodeSignAppRegistrationTenantId',
    AuthAKVName: 'CodeSignKeyVaultName',
    esrpClientId: 'CodeSignEsrpClientId',
    AuthSignCertName: 'CodeSignAuthSignCertificateName',
  }))
    assert.equal(inputs[input], `$(${variable})`);
  assert.equal(
    inputs.ServiceEndpointUrl,
    'https://api.esrp.microsoft.com/api/v2',
  );
  const operations = JSON.parse(inputs.inlineOperation);
  assert.deepEqual(
    operations.map(({ keyCode, operationCode }) => [keyCode, operationCode]),
    [
      ['CP-230012', 'SigntoolSign'],
      ['CP-230012', 'SigntoolVerify'],
    ],
  );
  assert.ok(operations.every(({ parameters }) => !Array.isArray(parameters)));
  assert.match(operations[0].parameters.TimeStamp, /\/tr .*\/td sha256/);
  assert.ok(
    windows.steps.some((step) =>
      step.pwsh?.includes('esrp-release-source.mjs'),
    ),
  );
  assert.doesNotMatch(
    JSON.stringify(windows),
    /esrp-client|esrp-sign|esrp-build|electron-builder\.esrp|SYSTEM_ACCESSTOKEN|HUABU_ESRP_STATE|Start-Process/,
  );
});

test('finalized Mac ZIPs get architecture-aware metadata and fresh blockmaps', async (t) => {
  const output = await mkdtemp(path.join(os.tmpdir(), 'huabu-mac-metadata-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const version = '1.2.3';
  const names = ['x64', 'arm64'].map(
    (arch) => `Huabu-${version}-${arch}-mac.zip`,
  );
  for (const name of names)
    await writeFile(path.join(output, name), randomBytes(128 * 1024));
  await createMacMetadata(output, version);
  const oldMap = await readFile(path.join(output, `${names[1]}.blockmap`));
  await appendFile(
    path.join(output, names[1]),
    'simulated notarization ticket',
  );
  await createMacMetadata(output, version);
  const metadata = YAML.parse(
    await readFile(path.join(output, 'latest-mac.yml'), 'utf8'),
  );
  assert.equal(metadata.version, version);
  assert.deepEqual(
    metadata.files.map(({ url }) => url),
    names,
  );
  assert.equal(metadata.path, names[0]);
  assert.equal(metadata.sha512, metadata.files[0].sha512);
  for (const file of metadata.files) {
    const bytes = await readFile(path.join(output, file.url));
    assert.equal(
      file.sha512,
      createHash('sha512').update(bytes).digest('base64'),
    );
    assert.equal(file.size, bytes.length);
    const blockmap = JSON.parse(
      gunzipSync(await readFile(path.join(output, `${file.url}.blockmap`))),
    );
    assert.equal(
      blockmap.files[0].sizes.reduce((sum, size) => sum + size, 0),
      bytes.length,
    );
  }
  assert.notDeepEqual(
    await readFile(path.join(output, `${names[1]}.blockmap`)),
    oldMap,
  );
  const original = await readFile(path.join(output, 'latest-mac.yml'), 'utf8');
  await rm(path.join(output, names[1]));
  await assert.rejects(createMacMetadata(output, version));
  assert.equal(
    await readFile(path.join(output, 'latest-mac.yml'), 'utf8'),
    original,
  );
});

test('release source rejects feature branches and tags outside main/release ancestry before rewriting the version', async (t) => {
  const log = t.mock.method(console, 'log', () => {});
  const repo = await mkdtemp(path.join(os.tmpdir(), 'huabu-release-source-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: repo,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  git('init', '--initial-branch=main');
  git('config', 'user.name', 'Release Test');
  git('config', 'user.email', 'test@example.invalid');
  await mkdir(path.join(repo, 'apps', 'desktop'), { recursive: true });
  const pkg = path.join(repo, 'apps', 'desktop', 'package.json');
  const original = '{"version":"0.0.0"}\n';
  await writeFile(pkg, original);
  git('add', '.');
  git('commit', '-m', 'Initial release');
  const base = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', base);
  assertTrustedTagCommit(repo, base);
  git('checkout', '-b', 'feature');
  await writeFile(path.join(repo, 'feature.txt'), 'feature');
  git('add', '.');
  git('commit', '-m', 'Feature only');
  const feature = git('rev-parse', 'HEAD');
  assert.throws(() => assertTrustedTagCommit(repo, feature), /not reachable/);
  git('update-ref', 'refs/remotes/origin/release-candidate', feature);
  assert.throws(() => assertTrustedTagCommit(repo, feature), /not reachable/);
  git('update-ref', 'refs/remotes/origin/release/1.2', feature);
  assertTrustedTagCommit(repo, feature);
  await assert.rejects(
    prepareRelease(repo, 'refs/heads/feature', feature, 'v1.2.3'),
    /Signing is forbidden/,
  );
  await assert.rejects(
    prepareRelease(repo, 'refs/heads/main', base, 'v1.2.3-01'),
    /valid semver/,
  );
  assert.equal(await readFile(pkg, 'utf8'), original);
  assert.deepEqual(
    await prepareRelease(
      repo,
      'refs/heads/release/1.2',
      feature,
      'v1.2.3-rc.1',
    ),
    {
      version: '1.2.3-rc.1',
      tag: 'v1.2.3-rc.1',
      installerName: 'Huabu-Setup-1.2.3-rc.1.exe',
    },
  );
  assert.equal(JSON.parse(await readFile(pkg, 'utf8')).version, '1.2.3-rc.1');
  git('remote', 'add', 'origin', repo);
  const beforeTag = await readFile(pkg, 'utf8');
  await assert.rejects(
    prepareRelease(repo, 'refs/tags/v9.9.9', feature, 'v1.0.0'),
    /not reachable/,
  );
  assert.equal(await readFile(pkg, 'utf8'), beforeTag);
  await prepareRelease(repo, 'refs/tags/v1.2.3', base, 'v9.9.9');
  assert.equal(JSON.parse(await readFile(pkg, 'utf8')).version, '1.2.3');
  assert.equal(
    log.mock.callCount(),
    0,
    'Library calls must not emit ADO commands',
  );

  const result = execFileSync(
    process.execPath,
    [fileURLToPath(new URL('./esrp-release-source.mjs', import.meta.url))],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        BUILD_SOURCESDIRECTORY: repo,
        BUILD_SOURCEBRANCH: 'refs/heads/release/1.2',
        BUILD_SOURCEVERSION: feature,
        RELEASE_TAG: 'v0.9.3-rc.4',
      },
    },
  );
  assert.match(
    result,
    /##vso\[task\.setvariable variable=DesktopVersion\]0\.9\.3-rc\.4/,
  );
  assert.match(
    result,
    /##vso\[task\.setvariable variable=ReleaseTag\]v0\.9\.3-rc\.4/,
  );
  assert.match(
    result,
    /##vso\[task\.setvariable variable=WindowsInstallerName\]Huabu-Setup-0\.9\.3-rc\.4\.exe/,
  );
});

test('nightly jobs share the pipeline start date and reject non-main sources or explicit tags', async (t) => {
  const repo = await mkdtemp(path.join(os.tmpdir(), 'huabu-nightly-source-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  await mkdir(path.join(repo, 'apps', 'desktop'), { recursive: true });
  const pkg = path.join(repo, 'apps', 'desktop', 'package.json');
  await writeFile(pkg, '{"version":"1.2.3-rc.1"}\n');
  const revision = 'abcdef0123456789abcdef0123456789abcdef01';
  const options = {
    nightly: true,
    date: new Date('2026-12-10T19:00:00Z'),
    buildId: '1430001',
  };
  const expected = {
    version: '1.2.3-nightly.20261211.gabcdef0.1430001',
    tag: 'v1.2.3-nightly.20261211.gabcdef0.1430001',
    installerName: 'Huabu-Setup-1.2.3-nightly.20261211.gabcdef0.1430001.exe',
  };
  for (let job = 0; job < 3; job++)
    assert.deepEqual(
      await prepareRelease(repo, 'refs/heads/main', revision, '', options),
      expected,
    );
  const stdout = execFileSync(
    process.execPath,
    [fileURLToPath(new URL('./esrp-release-source.mjs', import.meta.url))],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        BUILD_SOURCESDIRECTORY: repo,
        BUILD_SOURCEBRANCH: 'refs/heads/main',
        BUILD_SOURCEVERSION: revision,
        RELEASE_TAG: 'auto',
        NIGHTLY_BUILD: 'True',
        RELEASE_DATE: options.date.toISOString(),
        NIGHTLY_BUILD_ID: options.buildId,
      },
    },
  );
  assert.ok(
    stdout.includes(
      `##vso[task.setvariable variable=ReleaseTagOutput;isOutput=true]${expected.tag}`,
    ),
  );
  assert.equal(
    JSON.parse(await readFile(pkg, 'utf8')).version,
    expected.version,
  );
  const otherRun = await prepareRelease(repo, 'refs/heads/main', revision, '', {
    ...options,
    buildId: '1430002',
  });
  assert.equal(otherRun.tag, 'v1.2.3-nightly.20261211.gabcdef0.1430002');
  assert.notEqual(otherRun.installerName, expected.installerName);
  const before = await readFile(pkg, 'utf8');
  for (const ref of ['refs/heads/release', 'refs/tags/v1.2.3']) {
    await assert.rejects(
      prepareRelease(repo, ref, revision, '', options),
      /Nightly signing requires main/,
    );
  }
  await assert.rejects(
    prepareRelease(repo, 'refs/heads/main', revision, 'v1.2.3', options),
    /releaseTag as auto/,
  );
  await assert.rejects(
    prepareRelease(repo, 'refs/heads/main', revision, '', {
      nightly: true,
      date: new Date('invalid'),
    }),
    /valid pipeline start date/,
  );
  await assert.rejects(
    prepareRelease(repo, 'refs/heads/main', revision, '', {
      ...options,
      buildId: undefined,
    }),
    /pipeline build ID/,
  );
  await assert.rejects(
    prepareRelease(repo, 'refs/heads/main', revision, 'auto'),
    /Release tag must be valid semver/,
  );
  await assert.rejects(
    prepareRelease(repo, 'refs/heads/main', 'bad-sha', '', options),
    /full commit SHA/,
  );
  await assert.rejects(
    prepareRelease(repo, 'refs/heads/main', revision, expected.tag),
    /Use nightly mode/,
  );
  assert.equal(await readFile(pkg, 'utf8'), before);
});

test('ADO owns the daily nightly schedule and publishes only after draft asset upload succeeds', async () => {
  assert.equal(
    pipeline.parameters.find(({ name }) => name === 'releaseTag').default,
    'auto',
  );
  assert.deepEqual(pipeline.schedules, [
    {
      cron: '0 19 * * *',
      displayName: 'Nightly at 03:00 Asia/Shanghai',
      branches: { include: ['main'] },
      always: true,
    },
  ]);
  assert.deepEqual(pipeline.trigger.tags.exclude, ['v*-nightly.*']);
  assert.match(pipeline.variables.IsNightly, /Build\.Reason.*Schedule/);
  assert.match(pipeline.variables.IsNightly, /parameters\.nightly/);
  assert.match(pipeline.variables.ReleaseDate, /pipeline\.startTime/);
  const dateFormat = pipeline.variables.ReleaseDate.match(
    /^\$\[format\('([^']+)', pipeline\.startTime\)\]$/,
  )?.[1];
  assert.ok(dateFormat);
  const dateParts = {
    yyyy: '2026',
    MM: '12',
    dd: '10',
    HH: '19',
    mm: '00',
    ss: '00',
    K: 'Z',
  };
  assert.equal(
    dateFormat.replace(/\{0:([^}]+)\}/g, (_, specifier) => {
      assert.ok(
        Object.hasOwn(dateParts, specifier),
        `Unsupported Azure DateTime format specifier: ${specifier}`,
      );
      return dateParts[specifier];
    }),
    '2026-12-10T19:00:00Z',
  );
  const prepareSteps = pipeline.stages.flatMap(({ jobs }) =>
    jobs.flatMap(({ steps }) =>
      steps.filter(
        ({ pwsh, bash }) =>
          pwsh?.includes('esrp-release-source.mjs') ||
          bash?.includes('esrp-release-source.mjs'),
      ),
    ),
  );
  assert.equal(prepareSteps.length, 3);
  for (const { env } of prepareSteps) {
    assert.equal(env.NIGHTLY_BUILD, '$(IsNightly)');
    assert.equal(env.RELEASE_DATE, '$(ReleaseDate)');
    assert.equal(env.NIGHTLY_BUILD_ID, '$(Build.BuildId)');
  }
  assert.equal(prepareSteps[0].name, 'releaseSource');
  const release = pipeline.stages.find(({ stage }) => stage === 'Release')
    .jobs[0];
  assert.equal(
    release.variables.ReleaseTag,
    "$[stageDependencies.BuildMac.Windows.outputs['releaseSource.ReleaseTagOutput']]",
  );
  const [upload, publish] = release.steps.filter(
    ({ task }) => task === 'GitHubRelease@1',
  );
  assert.equal(upload.inputs.isDraft, true);
  assert.equal(upload.inputs.isPreRelease, '$(IsNightly)');
  assert.equal(
    publish.condition,
    "and(succeeded(), eq(variables['IsNightly'], 'True'), eq('${{ parameters.buildMacOS }}', 'True'))",
  );
  assert.equal(publish.inputs.isDraft, false);
  assert.equal(publish.inputs.isPreRelease, true);
  assert.equal(publish.inputs.assets, '');
  assert.equal(publish.inputs.assetUploadMode, 'replace');
  assert.equal(publish.inputs.makeLatest, 'false');
  assert.match(publish.inputs.releaseNotesInline, /Not a stable release/);
  assert.equal(publish.inputs.tag, upload.inputs.tag);
  assert.equal(publish.inputs.gitHubConnection, upload.inputs.gitHubConnection);
  assert.equal(
    existsSync(
      new URL('../../../.github/workflows/nightly.yml', import.meta.url),
    ),
    false,
  );
});

test('Mac stages copy Windows authentication and stop before finalization or release on ESRP failure', () => {
  const [build, sign, finalize, release] = pipeline.stages;
  assert.deepEqual(
    pipeline.stages.map(({ stage }) => stage),
    ['BuildMac', 'SignMac', 'FinalizeMac', 'Release'],
  );
  assert.equal(sign.dependsOn, build.stage);
  assert.equal(finalize.dependsOn, sign.stage);
  assert.deepEqual(release.dependsOn, [build.stage, finalize.stage]);
  assert.match(build.condition, /refs\/heads\/main/);
  for (const stage of [sign, finalize])
    assert.match(stage.condition, /^and\(succeeded\(\),/);
  assert.match(release.condition, /not\(failed\(\)\)/);
  assert.match(
    release.condition,
    /dependencies\.BuildMac\.result, 'Succeeded'/,
  );
  assert.equal(pipeline.variables['system.debug'], true);
  const signJob = sign.jobs[0];
  assert.deepEqual(signJob.pool, windows.pool);
  const windowsInputs = windows.steps.find(
    ({ task }) => task === 'EsrpCodeSigning@6',
  ).inputs;
  const tasks = signJob.steps.filter(
    ({ task }) => task === 'EsrpCodeSigning@6',
  );
  assert.equal(tasks.length, 2);
  const macOperations = [];
  for (const task of tasks) {
    const { FolderPath, Pattern, inlineOperation, SessionTimeout, ...auth } =
      task.inputs;
    const windowsAuth = Object.fromEntries(
      Object.entries(windowsInputs).filter(
        ([key]) =>
          ![
            'FolderPath',
            'Pattern',
            'inlineOperation',
            'SessionTimeout',
          ].includes(key),
      ),
    );
    assert.deepEqual(auth, windowsAuth);
    assert.equal(FolderPath, '$(Pipeline.Workspace)/mac-signing');
    assert.equal(Pattern, '*.zip');
    macOperations.push(...JSON.parse(inlineOperation));
    assert.equal(task.continueOnError, undefined);
    assert.equal(task.retryCountOnTaskFailure, undefined);
    assert.ok(task.timeoutInMinutes > SessionTimeout);
  }
  assert.equal(tasks[0].inputs.SessionTimeout, windowsInputs.SessionTimeout);
  assert.ok(tasks[1].inputs.SessionTimeout > tasks[0].inputs.SessionTimeout);
  assert.ok(
    Number(signJob.timeoutInMinutes) >
      tasks.reduce((total, task) => total + task.timeoutInMinutes, 0),
  );
  assert.deepEqual(macOperations, [
    {
      KeyCode: 'CP-401337-Apple',
      OperationCode: 'MacAppDeveloperSign',
      Parameters: { Hardening: '--options=runtime' },
      ToolName: 'sign',
      ToolVersion: '1.0',
    },
    {
      KeyCode: 'CP-401337-Apple',
      OperationCode: 'MacAppNotarize',
      Parameters: { BundleId: 'com.huabu.app' },
      ToolName: 'sign',
      ToolVersion: '1.0',
    },
  ]);
  const buildJob = build.jobs.find(({ job }) => job === 'BuildMac');
  const archive = buildJob.steps.find(({ bash }) => bash?.includes('ditto -c'));
  assert.match(
    archive.bash,
    /--dir --arm64 --x64 -c\.mac\.identity=- -c\.mac\.notarize=false/,
  );
  assert.match(archive.bash, /ditto -c -k --keepParent/);
  const finalScript = finalize.jobs[0].steps.find(({ bash }) =>
    bash?.includes('stapler staple'),
  ).bash;
  assert.match(finalScript, /set -Eeuo pipefail/);
  for (const command of [
    'codesign -dv --verbose=4',
    'codesign --verify --deep --strict -vvv',
    'spctl -a -vvv -t exec',
    'xcrun stapler validate',
    'com.apple.security.cs.allow-jit',
    'Developer ID Application: Microsoft Corporation',
    'runtime',
  ])
    assert.ok(finalScript.includes(command));
  assert.ok(
    finalScript.indexOf('stapler validate') < finalScript.indexOf('ditto -c'),
  );
  assert.ok(
    finalScript.indexOf('ditto -c') < finalScript.indexOf('esrp-release.mjs'),
  );
  const upload = release.jobs[0].steps.find(
    ({ task }) => task === 'GitHubRelease@1',
  );
  assert.equal(
    upload.inputs.gitHubConnection,
    '$(GitHubReleaseServiceConnection)',
  );
  assert.equal(upload.inputs.isDraft, true);
  assert.equal(upload.inputs.assetUploadMode, 'replace');
  assert.doesNotMatch(
    JSON.stringify(pipeline),
    /EsrpAppleCodeSigning|CSC_LINK|APPLE_ID/,
  );
});

const bash =
  process.platform === 'win32'
    ? 'C:\\Program Files\\Git\\bin\\bash.exe'
    : '/bin/bash';

test(
  'Mac finalization failures prevent packaging and metadata publication',
  { skip: !existsSync(bash) },
  async (t) => {
    const finalize = pipeline.stages.find(
      ({ stage }) => stage === 'FinalizeMac',
    );
    const script = finalize.jobs[0].steps
      .find(({ bash }) => bash?.includes('stapler staple'))
      .bash.replace(/\$\((?:Build|Agent|Pipeline)\.[^)]+\)/g, '${root}');
    for (const scenario of [
      'valid',
      'wrong-issuer',
      'no-runtime',
      'invalid-signature',
      'gatekeeper-rejected',
      'staple-failed',
      'invalid-ticket',
      'missing-jit',
      'helper-discovery-failed',
      'wrong-architecture',
    ]) {
      await t.test(scenario, () => {
        const mocks = `
        set -euo pipefail
        root=$(mktemp -d)
        trap 'rm -rf -- "$root"' EXIT
        function /usr/libexec/PlistBuddy() {
          case "$2" in
            "Print :CFBundleIdentifier") echo com.huabu.app ;;
            "Print :CFBundleShortVersionString") echo "$DESKTOP_VERSION" ;;
            "Print :CFBundleExecutable") echo Huabu ;;
            *) if [[ "$TEST_SCENARIO" == missing-jit ]]; then echo false; else echo true; fi ;;
          esac
        }
        function ditto() {
          if [[ "$1" == -x ]]; then
            mkdir -p "$4/Huabu.app/Contents/Frameworks/Huabu Helper.app"
          else
            echo FINAL_ARCHIVE
            printf zip > "$5"
          fi
        }
        function codesign() {
          if [[ "$1" == -dv ]]; then
            if [[ "$TEST_SCENARIO" == wrong-issuer ]]; then
              echo "Authority=Developer ID Application: Other Publisher (TESTTEAM)"
            else
              echo "Authority=Developer ID Application: Microsoft Corporation (TESTTEAM)"
            fi
            if [[ "$TEST_SCENARIO" == no-runtime ]]; then
              echo "CodeDirectory v=20500 size=42 flags=0x0(none)"
            else
              echo "CodeDirectory v=20500 size=42 flags=0x10000(runtime)"
            fi
          elif [[ "$1" == --verify && "$TEST_SCENARIO" == invalid-signature ]]; then
            return 7
          else
            echo entitlements
          fi
        }
        function xcrun() {
          if [[ "$2" == staple && "$TEST_SCENARIO" == staple-failed ]]; then return 7; fi
          if [[ "$2" == validate && "$TEST_SCENARIO" == invalid-ticket ]]; then return 7; fi
        }
        function spctl() { [[ "$TEST_SCENARIO" != gatekeeper-rejected ]]; }
        function lipo() {
          if [[ "$TEST_SCENARIO" == wrong-architecture ]]; then
            echo i386
          elif [[ "$2" == */mac-final-arm64/* ]]; then
            echo arm64
          else
            echo x86_64
          fi
        }
        function find() {
          if [[ "$TEST_SCENARIO" == helper-discovery-failed ]]; then return 7; fi
          printf '%s\\0' "$1/Huabu Helper.app"
        }
        function node() {
          echo METADATA_GENERATED
          for arch in arm64 x64; do printf blockmap > "$2/Huabu-$DESKTOP_VERSION-$arch-mac.zip.blockmap"; done
          printf metadata > "$2/latest-mac.yml"
        }
      `;
        const result = spawnSync(
          bash,
          ['--noprofile', '--norc', '-c', `${mocks}\n${script}`],
          {
            encoding: 'utf8',
            timeout: 30000,
            env: {
              ...process.env,
              TEST_SCENARIO: scenario,
              DESKTOP_VERSION: '1.2.3',
            },
          },
        );
        assert.ifError(result.error);
        if (scenario === 'valid') {
          assert.equal(result.status, 0, result.stderr);
          assert.match(result.stdout, /FINAL_ARCHIVE[\s\S]*METADATA_GENERATED/);
        } else {
          assert.notEqual(result.status, 0, result.stderr);
          assert.match(
            result.stderr,
            /macOS finalization failed \(arch=arm64,/,
          );
          assert.doesNotMatch(
            result.stdout,
            /FINAL_ARCHIVE|METADATA_GENERATED/,
          );
        }
      });
    }
  },
);

test('Windows generates the SBOM in the complete release output before publishing', () => {
  const validateIndex = windows.steps.findIndex(
    (step) => step.displayName === 'Validate Windows release assets',
  );
  const manifestSteps = windows.steps.filter(
    (step) => step.task === 'ManifestGeneratorTask@0',
  );
  assert.equal(manifestSteps.length, 1);
  const manifest = manifestSteps[0];
  assert.equal(windows.steps.indexOf(manifest), validateIndex + 1);
  assert.ok(validateIndex >= 0);
  assert.equal(manifest.displayName, 'Generate SBOM');
  assert.deepEqual(manifest.inputs, {
    BuildDropPath: '$(Build.SourcesDirectory)/../huabu-electron-out',
  });
  const publish = windows.steps[validateIndex + 2];
  assert.equal(publish.task, 'PublishPipelineArtifact@1');
  assert.deepEqual(publish.inputs, {
    targetPath: manifest.inputs.BuildDropPath,
    artifact: 'huabu-windows',
    publishLocation: 'pipeline',
  });
});

test(
  'signature gate rejects unsigned, untimestamped or unchanged installers before metadata refresh',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const step = windows.steps.find(
      (step) =>
        step.displayName ===
        'Verify installer signature and refresh update metadata',
    );
    for (const scenario of [
      'valid',
      'invalid',
      'missing-signer',
      'missing-timestamp',
      'unchanged',
      'refresh-failure',
    ]) {
      await t.test(scenario, () => {
        const script = `
        $ErrorActionPreference = 'Stop'
        function Get-AuthenticodeSignature {
          param($LiteralPath)
          [pscustomobject]@{
            Status = $(if ($env:TEST_SCENARIO -eq 'invalid') { 'NotSigned' } else { 'Valid' })
            SignerCertificate = $(if ($env:TEST_SCENARIO -ne 'missing-signer') { [pscustomobject]@{ Subject = 'Test Publisher' } })
            TimeStamperCertificate = $(if ($env:TEST_SCENARIO -ne 'missing-timestamp') { [pscustomobject]@{ Subject = 'Timestamp' } })
          }
        }
        function Get-FileHash {
          param($LiteralPath, $Algorithm)
          @{ Hash = $(if ($env:TEST_SCENARIO -eq 'unchanged') { 'before' } else { 'after' }) }
        }
        function node {
          $global:LASTEXITCODE = $(if ($env:TEST_SCENARIO -eq 'refresh-failure') { 7 } else { 0 })
          Write-Output 'METADATA_REFRESH_CALLED'
        }
        ${step.pwsh}
        Write-Output 'VALIDATED'
      `;
        const result = spawnSync(
          process.env.TF_BUILD ? 'pwsh.exe' : 'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-EncodedCommand',
            Buffer.from(script, 'utf16le').toString('base64'),
          ],
          {
            encoding: 'utf8',
            timeout: 30000,
            env: {
              ...process.env,
              TEST_SCENARIO: scenario,
              BUILD_SOURCESDIRECTORY: 'C:\\agent\\source',
              WINDOWS_INSTALLER_NAME: 'Huabu-Setup-1.2.3.exe',
              UNSIGNED_INSTALLER_HASH: 'before',
            },
          },
        );
        assert.ifError(result.error);
        if (scenario === 'valid') {
          assert.equal(result.status, 0, result.stderr);
          assert.match(
            result.stdout,
            /METADATA_REFRESH_CALLED[\s\S]*VALIDATED/,
          );
        } else {
          assert.notEqual(result.status, 0);
          assert.doesNotMatch(result.stdout, /VALIDATED/);
          if (scenario === 'refresh-failure') assert.equal(result.status, 7);
          else assert.doesNotMatch(result.stdout, /METADATA_REFRESH_CALLED/);
        }
      });
    }
  },
);
