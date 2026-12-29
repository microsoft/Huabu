// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

export function isPlainTextFence(language: unknown): boolean {
  return /^(?:text|txt|plaintext|ascii)?$/i.test(String(language ?? ''));
}
