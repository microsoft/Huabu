// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { expect, it } from 'vitest';

import {
  enrollmentKeySchema,
  enrollmentProofInput,
  tunnelHelloAuthSchema,
} from './device-enrollment.js';

const publicKey = {
  kty: 'EC',
  crv: 'P-256',
  x: 'TRMOR_NltV88B-ZM_9tGg5AmmUuEi7PwmJkgmPW8j3o',
  y: 'mjz1nDFHRwBWBV8K80Vo-j7A54Xu_Aww9tPIhjXYwSk',
};
const signature =
  'hj32qmD3wp6GqHEC0b2KykvskGKkBBxyX4Jz_G9q0dy5GQsvEN9GXEfLeEgjZucyu_2J6lqGhSkXdD5_Py0r0Q';

it('fixes the UTF-8 array and WebCrypto P1363 signature encoding', async () => {
  const text = enrollmentProofInput(
    'hello',
    'https://huabu.example',
    'nonce',
    'token-digest',
    'session',
    'device',
    'thread',
  );
  expect(text).toBe(
    '["huabu-agentlet-v2","hello","https://huabu.example","nonce","token-digest","session","device","thread"]',
  );
  const key = await crypto.subtle.importKey(
    'jwk',
    publicKey,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify'],
  );
  expect(
    await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      Uint8Array.from(
        atob(signature.replace(/-/g, '+').replace(/_/g, '/')),
        (char) => char.charCodeAt(0),
      ),
      new TextEncoder().encode(text),
    ),
  ).toBe(true);
});

it('requires a canonical public-only P-256 JWK and fixed-width signature', () => {
  expect(enrollmentKeySchema.safeParse(publicKey).success).toBe(true);
  for (const key of [
    { ...publicKey, d: 'private-field' },
    { ...publicKey, crv: 'P-384' },
    { ...publicKey, x: publicKey.x + '=' },
  ]) {
    expect(enrollmentKeySchema.safeParse(key).success).toBe(false);
  }
  const auth = { scheme: 'es256-p256-v1', accessToken: 'token', signature };
  expect(tunnelHelloAuthSchema.safeParse(auth).success).toBe(true);
  // ASN.1 sequence containing two 32-byte positive integers.
  const der = Uint8Array.of(
    0x30,
    68,
    2,
    32,
    ...new Uint8Array(32).fill(1),
    2,
    32,
    ...new Uint8Array(32).fill(2),
  );
  expect(
    tunnelHelloAuthSchema.safeParse({
      ...auth,
      signature: btoa(String.fromCharCode(...der)).replace(/=/g, ''),
    }).success,
  ).toBe(false);
});
