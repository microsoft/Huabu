// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import YAML from 'yaml';

import afterPack from './after-pack.mjs';
import { buildEula, toRtf } from './build-eula.mjs';

test('RTF escapes syntax and round-trips the complete canonical Unicode body', async () => {
  await buildEula();
  const text = await readFile(
    new URL('../packaging/EULA.txt', import.meta.url),
    'utf8',
  );
  const rtf = await readFile(
    new URL('../packaging/EULA.rtf', import.meta.url),
    'ascii',
  );
  assert.equal(rtf, toRtf(text));
  assert.equal(
    await readFile(
      new URL('../build-resources/license_en.txt', import.meta.url),
      'utf8',
    ),
    text,
  );
  const sample = 'A {license}\\path\n[●] — \u{1f600}';
  const body = toRtf(sample).split('\n').slice(1).join('\n').slice(0, -2);
  const decoded = body
    .replace(/\\par\n/g, '\n')
    .replace(/\\u(-?\d+)\?|\\([\\{}])/g, (_match, code, escaped) =>
      code === undefined
        ? escaped
        : String.fromCharCode(
            Number(code) < 0 ? Number(code) + 65536 : Number(code),
          ),
    );
  assert.equal(decoded, sample);
  assert.equal(toRtf('one\r\ntwo'), toRtf('one\ntwo'));
});

test('packaging rejects absent or changed EULAs before signing, including the Windows install root', async () => {
  const appOutDir = await mkdtemp(join(tmpdir(), 'huabu-license-package-'));
  const text = await readFile(
    new URL('../packaging/EULA.txt', import.meta.url),
    'utf8',
  );
  const context = { appOutDir, electronPlatformName: 'win32' };
  try {
    await assert.rejects(afterPack(context));
    await mkdir(join(appOutDir, 'resources'));
    await writeFile(join(appOutDir, 'resources', 'EULA.txt'), text);
    await assert.rejects(afterPack(context));
    await writeFile(join(appOutDir, 'EULA.txt'), text);
    await afterPack(context);
    await writeFile(join(appOutDir, 'resources', 'EULA.txt'), 'changed');
    await assert.rejects(afterPack(context), /must match/);
    const resources = join(appOutDir, 'Huabu.app', 'Contents', 'Resources');
    await mkdir(resources, { recursive: true });
    await writeFile(join(resources, 'EULA.txt'), text);
    await afterPack({
      ...context,
      electronPlatformName: 'darwin',
      packager: { appInfo: { productFilename: 'Huabu' } },
    });
  } finally {
    await rm(appOutDir, { recursive: true, force: true });
  }
});

test('both release publishers attach the canonical EULA and link its download', async () => {
  const pipeline = YAML.parse(
    await readFile(
      new URL('../../../azure-pipelines.yml', import.meta.url),
      'utf8',
    ),
  );
  const steps = pipeline.stages.find(({ stage }) => stage === 'Release').jobs[0]
    .steps;
  const releases = steps
    .filter(({ task }) => task === 'GitHubRelease@1')
    .map(({ inputs }) => inputs);
  assert.match(releases[0].assets, /\/windows\/EULA\.txt/);
  for (const release of releases) {
    assert.equal(release.releaseNotesSource, 'inline');
    assert.equal(release.releaseNotes, undefined);
    assert.match(
      release.releaseNotesInline,
      /releases\/download\/\$\(ReleaseTag\)\/EULA\.txt/,
    );
  }
  const workflow = YAML.parse(
    await readFile(
      new URL('../../../.github/workflows/release.yml', import.meta.url),
      'utf8',
    ),
  );
  const publication = workflow.jobs.prepare.steps.find(
    ({ name }) => name === 'Publish license and link from release notes',
  );
  assert.match(
    publication.run,
    /gh release upload .*apps\/desktop\/packaging\/EULA\.txt/,
  );
  assert.match(publication.run, /gh release edit .*--notes/);
});
