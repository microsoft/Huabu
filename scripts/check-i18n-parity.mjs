#!/usr/bin/env node
// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, join, relative } from 'node:path';

const DEFAULT_LOCALE = 'en';
const RESOURCES_DIR = join(
  process.cwd(),
  'apps',
  'web',
  'src',
  'i18n',
  'resources',
);

function listDirectories(path) {
  return readdirSync(path).filter((entry) =>
    statSync(join(path, entry)).isDirectory(),
  );
}

function listJsonFiles(path) {
  return readdirSync(path).filter((entry) => extname(entry) === '.json');
}

function flattenMessages(value, prefix = '') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return prefix ? [prefix] : [];
  }

  return Object.entries(value).flatMap(([key, child]) =>
    flattenMessages(child, prefix ? `${prefix}.${key}` : key),
  );
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

const PLURAL_SUFFIX = /_(zero|one|two|few|many|other)$/;

/**
 * Plural keys follow the target language's CLDR categories, not English's
 * `_one` / `_other` pair: Russian, for example, also needs `_few` and `_many`.
 * Every plural key group of the default locale must therefore exist with the
 * union of its default-locale suffixes and the locale's own categories.
 */
function expectedLocaleKeys(referenceKeys, locale) {
  const categories = new Intl.PluralRules(locale).resolvedOptions()
    .pluralCategories;
  const expected = new Set();

  for (const key of referenceKeys) {
    expected.add(key);
    const match = key.match(PLURAL_SUFFIX);
    if (!match) continue;
    const base = key.slice(0, -match[0].length);
    if (!referenceKeys.has(`${base}_other`)) continue;
    for (const category of categories) expected.add(`${base}_${category}`);
  }

  return expected;
}

function compareKeySets(referenceKeys, candidateKeys) {
  return {
    missing: [...referenceKeys].filter((key) => !candidateKeys.has(key)).sort(),
    extra: [...candidateKeys].filter((key) => !referenceKeys.has(key)).sort(),
  };
}

const localeDirs = listDirectories(RESOURCES_DIR);
if (!localeDirs.includes(DEFAULT_LOCALE)) {
  throw new Error(
    `Default locale "${DEFAULT_LOCALE}" not found in ${RESOURCES_DIR}`,
  );
}

const defaultLocaleDir = join(RESOURCES_DIR, DEFAULT_LOCALE);
const namespaces = listJsonFiles(defaultLocaleDir);
const failures = [];

for (const locale of localeDirs) {
  if (locale === DEFAULT_LOCALE) continue;

  const localeDir = join(RESOURCES_DIR, locale);
  const localeNamespaces = new Set(listJsonFiles(localeDir));

  for (const namespace of namespaces) {
    const referencePath = join(defaultLocaleDir, namespace);
    const candidatePath = join(localeDir, namespace);

    if (!localeNamespaces.has(namespace)) {
      failures.push(
        `${relative(process.cwd(), localeDir)} is missing namespace file ${namespace}`,
      );
      continue;
    }

    const referenceKeys = expectedLocaleKeys(
      new Set(flattenMessages(readJson(referencePath))),
      locale,
    );
    const candidateKeys = new Set(flattenMessages(readJson(candidatePath)));
    const { missing, extra } = compareKeySets(referenceKeys, candidateKeys);

    if (missing.length > 0) {
      failures.push(
        `${relative(process.cwd(), candidatePath)} is missing keys:\n${missing
          .map((key) => `  - ${key}`)
          .join('\n')}`,
      );
    }

    if (extra.length > 0) {
      failures.push(
        `${relative(process.cwd(), candidatePath)} has extra keys:\n${extra
          .map((key) => `  - ${key}`)
          .join('\n')}`,
      );
    }
  }

  const extraNamespaces = [...localeNamespaces]
    .filter((namespace) => !namespaces.includes(namespace))
    .sort();
  if (extraNamespaces.length > 0) {
    failures.push(
      `${relative(process.cwd(), localeDir)} has extra namespace files:\n${extraNamespaces
        .map((namespace) => `  - ${basename(namespace)}`)
        .join('\n')}`,
    );
  }
}

if (failures.length > 0) {
  console.error('i18n parity check failed:\n');
  console.error(failures.join('\n\n'));
  process.exit(1);
}

console.log(
  `i18n parity check passed for ${localeDirs.length} locales across ${namespaces.length} namespace file(s).`,
);
