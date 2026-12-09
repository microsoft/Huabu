// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { InMemoryBubbleStore } from '@octostaff/bubble';
import { expect, it } from 'vitest';

import { quotedImageParts } from './quoted-images.js';
import { openBubbleIdentity, spaceTargetId } from '../../../identity/bubble.js';
import {
  openPersonalSettings,
  useCaller,
} from '../../../identity/personal-settings.js';
import { createMemoryWorkspacePreferences } from '../../../identity/preferences.js';
import { storageResourceDirectory } from '../../../identity/resources.js';
import { mountTestWorkspace } from '../../../storage/testing.js';
import { getWorkspaceHandle } from '../../../workspace.js';

import type { QuotedComment } from '@huabu/shared';

/** A 2x2 PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR4nGP8z8Dwn4GBgYEBAAcmAQAbl2QOAAAAAElFTkSuQmCC',
  'base64',
);

async function callerReading(spaces: readonly string[]) {
  const workspace = getWorkspaceHandle();
  if (!workspace) throw new Error('Expected the real test Workspace');
  const store = new InMemoryBubbleStore();
  await store.principals.upsert({ principalId: 'member', kind: 'user' });
  for (const grant of [
    { target: { type: 'system' }, role: 'member' },
    ...spaces.map((space) => ({
      target: {
        type: 'huabu.space' as const,
        id: spaceTargetId(workspace.workspaceId, space),
      },
      role: 'huabu.space.owner' as const,
    })),
  ] as const) {
    await store.grants.add({
      ...grant,
      principalId: 'member',
      grantedByPrincipalId: null,
    });
  }
  const bubble = await openBubbleIdentity({
    authenticator: [{ driver: 'master-key', masterKey: 'test-only-key' }],
    store,
    preferences: createMemoryWorkspacePreferences(),
    resources: storageResourceDirectory,
  });
  const identity = await bubble.service.resolvePrincipal?.('member');
  if (!identity) throw new Error('Expected the admitted member');
  return identity;
}

const comment = (quote: string, canvasId: string): QuotedComment => ({
  quote,
  comment: 'Look',
  contextBefore: '',
  contextAfter: '',
  source: { kind: 'note', canvasId, nodeId: 'note', snapshotRevision: 'rev' },
});

it('attaches a quoted image once however often it is quoted, and reads one from another Space', async () => {
  const opened = await mountTestWorkspace(
    { structured: { kind: 'disk' }, blobs: { kind: 'disk' } },
    'huabu-quoted-images-',
  );
  try {
    for (const canvasId of ['own', 'other']) {
      await opened.storage.structured
        .spaces()
        .create({ canvasId, title: canvasId });
    }
    await opened.storage.space('own').artifacts.put('here.png', PNG);
    await opened.storage.space('other').artifacts.put('there.png', PNG);
    const caller = await callerReading(['own', 'other']);
    await openPersonalSettings(async () => {
      useCaller(caller);
      const parts = await quotedImageParts(
        [
          // The same image quoted twice, and a bare key from another Space.
          comment('A ![](here.png) and again ![](here.png)', 'own'),
          comment('![](here.png)', 'own'),
          comment('From elsewhere ![](there.png)', 'other'),
        ],
        'own',
      );
      expect(parts.filter((part) => part.type === 'image')).toHaveLength(2);
      const names = parts.flatMap((part) =>
        part.type === 'text' ? [part.text] : [],
      );
      expect(names.join('\n')).toContain('Quoted image 1');
      expect(names.join('\n')).toContain('Quoted image 2');
      expect(names.join('\n')).not.toContain('Quoted image 3');
    });
  } finally {
    await opened.close();
  }
});

it('refuses a quoted image from a Space the caller cannot read, as other turn images are', async () => {
  const opened = await mountTestWorkspace(
    { structured: { kind: 'disk' }, blobs: { kind: 'disk' } },
    'huabu-quoted-images-',
  );
  try {
    for (const canvasId of ['own', 'private']) {
      await opened.storage.structured
        .spaces()
        .create({ canvasId, title: canvasId });
    }
    await opened.storage.space('private').artifacts.put('secret.png', PNG);
    const caller = await callerReading(['own']);
    await openPersonalSettings(async () => {
      useCaller(caller);
      await expect(
        quotedImageParts([comment('![](secret.png)', 'private')], 'own'),
      ).rejects.toThrow('not readable');
    });
  } finally {
    await opened.close();
  }
});
