// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Which artifact names a body of text mentions.
 *
 * The artifact sweep decides use by name: a file is in use when something that
 * counts mentions its name. Names are matched wherever they occur — a `src`
 * field, a Markdown image, a URL, a sentence — so a new place to cite an
 * artifact is covered without teaching this module about it.
 *
 * A name is mentioned when it appears anywhere in the text, whatever stands
 * next to it and in whatever letter case. That errs one way only: text that
 * merely contains a name keeps a file nobody uses, and never the reverse. A
 * sweep that deletes cannot afford the reverse.
 */

/** Characters almost every artifact name is made of, lower-cased. */
const PLAIN_NAME = /^[a-z0-9_.-]+$/;

export interface MentionScanner {
  /** Record the names a string mentions. */
  feedText(text: string): void;
  /** Record the names any string inside a JSON-like value mentions. */
  feedValue(value: unknown): void;
  /** The names mentioned so far. */
  readonly mentioned: ReadonlySet<string>;
  /** Whether every name looked for has been mentioned: nothing left to learn. */
  readonly complete: boolean;
}

/** Look for `names` in whatever is fed. */
export function createMentionScanner(names: Iterable<string>): MentionScanner {
  const all = new Set(names);
  const mentioned = new Set<string>();

  // Plain names: found by cutting the text into runs of name characters and
  // looking up every stretch of a run that is as long as some name.
  const plain = new Map<string, string[]>();
  const lengths = new Set<number>();
  // Other names (spaces, non-ASCII): each is searched for as written, in both
  // Unicode forms a file system may hand back, and as a URL carries it.
  const literal: { readonly name: string; readonly forms: string[] }[] = [];
  for (const name of all) {
    const lower = name.toLowerCase();
    if (PLAIN_NAME.test(lower)) {
      const same = plain.get(lower);
      if (same) same.push(name);
      else plain.set(lower, [name]);
      lengths.add(lower.length);
    } else {
      const forms = new Set<string>();
      // The text is lower-cased before it is searched, and a URL carries the
      // name as written: `É` is `%C3%89`, not the `%C3%A9` of `é`. So the
      // encoded forms come from the name in its own case, both cases of it.
      for (const written of [name, lower]) {
        for (const form of [
          written.normalize('NFC'),
          written.normalize('NFD'),
        ]) {
          forms.add(form.toLowerCase());
          forms.add(encodeURIComponent(form).toLowerCase());
          forms.add(encodeURI(form).toLowerCase());
        }
      }
      literal.push({ name, forms: [...forms] });
    }
  }
  const byLength = [...lengths].sort((a, b) => a - b);
  const shortest = byLength[0] ?? 0;
  // How every plain name begins: a stretch that does not begin like one is
  // not looked up at all, which is what keeps a megabyte of base64 cheap.
  const headLength = Math.min(4, shortest);
  const heads = new Set<string>();
  for (const lower of plain.keys()) heads.add(lower.slice(0, headLength));
  const runs =
    shortest > 0 ? new RegExp(`[a-z0-9_.-]{${shortest},}`, 'g') : null;

  function hit(lower: string): void {
    for (const name of plain.get(lower) ?? []) mentioned.add(name);
  }

  function feedText(text: string): void {
    if (mentioned.size === all.size || text.length === 0) return;
    const lower = text.toLowerCase();
    if (runs) {
      for (const run of lower.match(runs) ?? []) {
        // Every stretch, the whole run included: a name with something
        // attached (`\nname` inside quoted JSON, `name.bak`, a prefix glued
        // on), and a name that is itself the beginning of another.
        for (let start = 0; start + shortest <= run.length; start += 1) {
          if (!heads.has(run.substr(start, headLength))) continue;
          for (const length of byLength) {
            if (start + length > run.length) break;
            const part = run.substr(start, length);
            if (plain.has(part)) hit(part);
          }
        }
      }
    }
    for (const { name, forms } of literal) {
      if (mentioned.has(name)) continue;
      if (forms.some((form) => lower.includes(form))) mentioned.add(name);
    }
  }

  function feedValue(value: unknown): void {
    if (typeof value === 'string') {
      feedText(value);
    } else if (Array.isArray(value)) {
      for (const item of value) feedValue(item);
    } else if (value !== null && typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) {
        feedText(key);
        feedValue(item);
      }
    }
  }

  return {
    feedText,
    feedValue,
    mentioned,
    get complete() {
      return mentioned.size === all.size;
    },
  };
}
