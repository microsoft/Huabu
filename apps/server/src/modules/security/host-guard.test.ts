// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import { resolveAllowedHostnames } from './host-guard.js';

describe('resolveAllowedHostnames', () => {
  it('includes the canonical public hostname without duplicate configuration', () => {
    expect(
      resolveAllowedHostnames({
        HUABU_PUBLIC_ORIGIN: 'https://huabu.example.com:8443',
      }),
    ).toEqual(
      new Set(['localhost', '127.0.0.1', '[::1]', 'huabu.example.com']),
    );
  });

  it('keeps HUABU_ALLOWED_HOSTS as optional extra aliases', () => {
    expect(
      resolveAllowedHostnames({
        HUABU_PUBLIC_ORIGIN: 'https://huabu.example.com',
        HUABU_ALLOWED_HOSTS: '192.168.1.50, admin.example.com',
      }),
    ).toEqual(
      new Set([
        'localhost',
        '127.0.0.1',
        '[::1]',
        'huabu.example.com',
        '192.168.1.50',
        'admin.example.com',
      ]),
    );
  });

  it('defers invalid public-origin reporting to deployment validation', () => {
    expect(
      resolveAllowedHostnames({
        HUABU_PUBLIC_ORIGIN: 'file:///tmp/huabu',
      }),
    ).toEqual(new Set(['localhost', '127.0.0.1', '[::1]']));
  });

  it('matches bare and bracketed IPv6 aliases to the URL hostname', () => {
    const origin = 'https://[2001:db8::11]:8443';
    const allowed = resolveAllowedHostnames({
      HUABU_PUBLIC_ORIGIN: origin,
      HUABU_ALLOWED_HOSTS: '2001:DB8::11, [2001:0DB8:0:0:0:0:0:11]',
    });
    expect(allowed).toEqual(
      new Set(['localhost', '127.0.0.1', '[::1]', new URL(origin).hostname]),
    );
  });

  it('does not turn a configured authority or path into an allowed IP alias', () => {
    const allowed = resolveAllowedHostnames({
      HUABU_ALLOWED_HOSTS: '[2001:db8::11]:3001, [2001:db8::12]/path',
    });
    expect(allowed.has('[2001:db8::11]')).toBe(false);
    expect(allowed.has('[2001:db8::12]')).toBe(false);
  });
});
