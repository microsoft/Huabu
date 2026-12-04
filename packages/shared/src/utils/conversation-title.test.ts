// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import {
  acceptsConversationTitle,
  extractTitleFromText,
  normalizeAcpConversationTitle,
  normalizeConversationTitle,
  normalizeConversationTitleSource,
  questionConversationTitle,
  stripInlineMarkdown,
} from './conversation-title.js';

const promptLikeTitle =
  'You are a helpful assistant collaborating with a user inside **Huabu**, an infinite visual Space. The user works on an i';

describe('conversation title normalization', () => {
  it.each([
    ['', undefined],
    [' \n\t ', undefined],
    ['# **Research plan**', 'Research plan'],
    ['Intro\n## Specific topic', 'Specific topic'],
    ['\r\nFirst line\r\nSecond line', 'First line'],
    ['> - **Topic** and `code`', 'Topic and code'],
    ['[Link](https://example.com) and ![image](image.png)', 'Link and image'],
    ['A'.repeat(80), 'A'.repeat(50)],
  ])('extracts the shared fallback from %j', (input, expected) => {
    expect(extractTitleFromText(input as string)).toBe(expected);
  });

  it('preserves host/manual normalization and truncation semantics', () => {
    expect(normalizeConversationTitle(' \n A  useful\t title ')).toBe(
      'A useful title',
    );
    expect(normalizeConversationTitle('x'.repeat(121))).toHaveLength(120);
    expect(normalizeConversationTitle(promptLikeTitle)).toBe(promptLikeTitle);
  });

  it.each([undefined, null, 1, {}, '', ' \n '])(
    'rejects empty/non-string titles: %j',
    (value) => {
      expect(normalizeConversationTitle(value)).toBeNull();
      expect(normalizeAcpConversationTitle(value)).toBeNull();
    },
  );

  it.each([
    promptLikeTitle,
    promptLikeTitle.replace(/\*\*/g, ''),
    promptLikeTitle.replace(/\*\*/g, '__'),
    promptLikeTitle.replace(/\*\*/g, '`'),
    '> **You are a helpful assistant collaborating with a user inside Huabu**, an infinite visual Space.',
    '# You are a helpful assistant collaborating with a user inside **Huabu**',
    '“You are a helpful assistant collaborating with a user inside Huabu, an infinite visual Space.”',
    'YOU ARE A HELPFUL ASSISTANT COLLABORATING WITH A USER INSIDE HUABU',
  ])('accepts prompt-like text without prefix filtering: %s', (value) => {
    expect(normalizeAcpConversationTitle(value)).toBe(
      value.replace(/\s+/g, ' ').trim(),
    );
  });

  it('rejects overlong normalized ACP values rather than converting prose into a title', () => {
    expect(normalizeAcpConversationTitle('x'.repeat(121))).toBeNull();
    expect(normalizeAcpConversationTitle('x'.repeat(120))).toBe(
      'x'.repeat(120),
    );
    expect(normalizeAcpConversationTitle(`  ${'x'.repeat(120)}\t `)).toBe(
      'x'.repeat(120),
    );
  });

  it.each([
    'A useful\ntitle',
    'A useful\rtitle',
    'A useful\r\ntitle',
    ` \n${'x'.repeat(120)}\t `,
  ])('rejects multiline ACP values: %j', (value) => {
    expect(normalizeAcpConversationTitle(value)).toBeNull();
  });

  it.each([
    'A useful title',
    'You are a helpful assistant',
    'You are a helpful assistant collaborating with a user inside another app',
    'You are a helpful assistant collaborating with a user inside HuabuTools',
    'Discuss the Huabu system prompt',
    'The user works on an infinite Space',
  ])(
    'does not guess from generic assistant or product language: %s',
    (value) => {
      expect(normalizeAcpConversationTitle(`  ${value}\t `)).toBe(value);
    },
  );
});

describe('stripInlineMarkdown links', () => {
  it.each([
    ['see [docs](https://example.com) now', 'see docs now'],
    ['![alt](a.png) caption', 'alt caption'],
    ['[Foo](https://en.wikipedia.org/wiki/Foo_(bar))', 'Foo'],
    ['[unclosed](https://example.com', '[unclosed](https://example.com'],
    ['![report \\[draft](image.png)', 'report \\[draft'],
    ['[a \\[b\\] c](https://example.com) d', 'a \\[b\\] c d'],
  ])('strips %s', (input, expected) => {
    expect(stripInlineMarkdown(input)).toBe(expected);
  });

  it.each(['![', '![](', '[](', '![]((', '[a]((b', '![\\', '[\\[', '\\'])(
    'stays linear on repeated unclosed %s',
    (unit) => {
      const input = unit.repeat(50_000);
      const started = performance.now();
      expect(stripInlineMarkdown(input)).toBe(input);
      expect(performance.now() - started).toBeLessThan(1_000);
    },
  );
});

describe('conversation title source priority and provenance', () => {
  it('normalizes legacy generated provenance to agent and rejects unknown sources', () => {
    expect(normalizeConversationTitleSource('generated')).toBe('agent');
    expect(normalizeConversationTitleSource('agent')).toBe('agent');
    expect(normalizeConversationTitleSource('user')).toBe('user');
    expect(normalizeConversationTitleSource('acp')).toBe('acp');
    expect(normalizeConversationTitleSource('fallback')).toBe('fallback');
    expect(normalizeConversationTitleSource('unknown')).toBeNull();
  });

  it('orders user > agent > acp > fallback while allowing same-rank updates', () => {
    const t = (source: unknown, title: string | null = 'Title') =>
      ({ title, source }) as Parameters<typeof acceptsConversationTitle>[0];
    expect(
      acceptsConversationTitle({ title: null, source: null }, 'fallback'),
    ).toBe(true);
    expect(acceptsConversationTitle(t('fallback'), 'acp')).toBe(true);
    expect(acceptsConversationTitle(t('acp'), 'agent')).toBe(true);
    expect(acceptsConversationTitle(t('agent'), 'agent')).toBe(true);
    expect(acceptsConversationTitle(t('generated'), 'agent')).toBe(true);
    expect(acceptsConversationTitle(t('agent'), 'acp')).toBe(false);
    expect(acceptsConversationTitle(t('generated'), 'acp')).toBe(false);
    expect(acceptsConversationTitle(t('user'), 'agent')).toBe(false);
    expect(acceptsConversationTitle(t('user'), 'user')).toBe(true);
  });

  it('maps Question node label provenance accurately across user, agent, and legacy generated sources', () => {
    expect(
      questionConversationTitle({
        label: 'User chosen',
        labelSource: 'user',
      }),
    ).toEqual({
      protected: true,
      title: { title: 'User chosen', source: 'user' },
    });
    expect(
      questionConversationTitle({
        label: 'Agent chosen',
        labelSource: 'agent',
      }),
    ).toEqual({
      protected: true,
      title: { title: 'Agent chosen', source: 'agent' },
    });
    expect(
      questionConversationTitle({
        label: 'Legacy generated',
        labelSource: 'auto',
        conversationTitleSource: 'generated',
      }),
    ).toEqual({
      protected: false,
      title: { title: 'Legacy generated', source: 'agent' },
    });
    expect(
      questionConversationTitle({
        label: 'Question 1',
        labelSource: 'auto',
      }),
    ).toEqual({
      protected: false,
      title: { title: 'Question 1', source: 'fallback' },
    });
  });
});
