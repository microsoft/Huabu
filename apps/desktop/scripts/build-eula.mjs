// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function toRtf(text) {
  const escaped = text
    .replace(/\r\n?/g, '\n')
    .replace(/[\\{}\n]|[^\x20-\x7e]/g, (character) => {
      if (character === '\n') return '\\par\n';
      if ('\\{}'.includes(character)) return `\\${character}`;
      const code = character.charCodeAt(0);
      return `\\u${code > 32767 ? code - 65536 : code}?`;
    });
  return `{\\rtf1\\ansi\\ansicpg1252\\deff0\\uc1{\\fonttbl{\\f0 Arial;}}\\f0\\fs22\n${escaped}}\n`;
}

export async function buildEula() {
  const text = await readFile(
    new URL('../packaging/EULA.txt', import.meta.url),
    'utf8',
  );
  if (!text.trim()) throw new Error('The EULA text must not be empty.');
  await Promise.all([
    writeFile(
      new URL('../packaging/EULA.rtf', import.meta.url),
      toRtf(text),
      'ascii',
    ),
    writeFile(
      new URL('../build-resources/license_en.txt', import.meta.url),
      text,
      'utf8',
    ),
  ]);
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
)
  await buildEula();
