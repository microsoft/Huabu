// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  isNightlyVersion,
  nightlyVersion,
} from '../../../scripts/build-version.mjs';

const releaseBranch = /^refs\/heads\/(?:main|release(?:\/.+)?)$/;
const remoteReleaseBranch =
  /^refs\/remotes\/origin\/(?:main|release(?:\/.+)?)$/;

export function assertTrustedTagCommit(cwd, revision) {
  const refs = execFileSync(
    'git',
    ['for-each-ref', '--format=%(refname)', 'refs/remotes/origin'],
    { cwd, encoding: 'utf8' },
  )
    .trim()
    .split(/\r?\n/)
    .filter((ref) => remoteReleaseBranch.test(ref));
  for (const ref of refs) {
    const result = spawnSync(
      'git',
      ['merge-base', '--is-ancestor', revision, ref],
      { cwd },
    );
    if (result.error) throw result.error;
    if (result.status === 0) return;
    assert.equal(
      result.status,
      1,
      `Cannot check tag ancestry against ${ref}: ${result.stderr}`,
    );
  }
  throw new Error(
    'Release tag commit is not reachable from origin/main, origin/release or origin/release/*; signing is forbidden',
  );
}

export async function prepareRelease(
  cwd,
  ref,
  revision,
  manualTag,
  { nightly = false, date, buildId } = {},
) {
  assert.ok(
    releaseBranch.test(ref) || ref.startsWith('refs/tags/'),
    `Signing is forbidden for source ref: ${ref}`,
  );
  const packagePath = path.join(cwd, 'apps', 'desktop', 'package.json');
  const pkg = JSON.parse(await readFile(packagePath, 'utf8'));
  let tag;
  if (nightly) {
    assert.equal(ref, 'refs/heads/main', 'Nightly signing requires main');
    assert.ok(
      !manualTag || manualTag === 'auto',
      'Leave releaseTag as auto for nightly builds',
    );
    assert.ok(
      date instanceof Date && Number.isFinite(date.getTime()),
      'Nightly builds require a valid pipeline start date',
    );
    assert.ok(buildId, 'Nightly builds require a pipeline build ID');
    tag = `v${nightlyVersion({ productVersion: pkg.version, revision, date, buildId })}`;
  } else {
    tag = ref.startsWith('refs/tags/')
      ? ref.slice('refs/tags/'.length)
      : manualTag;
    assert.ok(
      !isNightlyVersion(tag?.slice(1) ?? ''),
      'Use nightly mode on main instead of supplying a nightly tag',
    );
  }
  assert.match(
    tag ?? '',
    /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/,
    'Release tag must be valid semver prefixed with v',
  );
  if (ref.startsWith('refs/tags/')) {
    execFileSync(
      'git',
      [
        'fetch',
        '--prune',
        '--no-tags',
        'origin',
        '+refs/heads/main:refs/remotes/origin/main',
        '+refs/heads/release*:refs/remotes/origin/release*',
      ],
      { cwd, stdio: 'inherit' },
    );
    assertTrustedTagCommit(cwd, revision);
  }
  const version = tag.slice(1);
  pkg.version = version;
  await writeFile(packagePath, `${JSON.stringify(pkg, null, 2)}\n`);
  return { version, tag, installerName: `Huabu-Setup-${version}.exe` };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { version, tag, installerName } = await prepareRelease(
    process.env.BUILD_SOURCESDIRECTORY,
    process.env.BUILD_SOURCEBRANCH ?? '',
    process.env.BUILD_SOURCEVERSION,
    process.env.RELEASE_TAG,
    {
      nightly: process.env.NIGHTLY_BUILD?.toLowerCase() === 'true',
      date: new Date(process.env.RELEASE_DATE ?? ''),
      buildId: process.env.NIGHTLY_BUILD_ID,
    },
  );
  console.log(`Desktop version: ${version}`);
  console.log(`##vso[task.setvariable variable=DesktopVersion]${version}`);
  console.log(`##vso[task.setvariable variable=ReleaseTag]${tag}`);
  console.log(
    `##vso[task.setvariable variable=ReleaseTagOutput;isOutput=true]${tag}`,
  );
  console.log(
    `##vso[task.setvariable variable=WindowsInstallerName]${installerName}`,
  );
}
