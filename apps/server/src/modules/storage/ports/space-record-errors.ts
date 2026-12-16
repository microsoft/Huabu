// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

const unavailableRecords = new WeakSet<Error>();

export function markUnavailableSpaceRecord(error: unknown): void {
  if (
    error instanceof Error &&
    (error instanceof SyntaxError || 'syscall' in error)
  ) {
    unavailableRecords.add(error);
  }
}

export function isUnavailableSpaceRecord(error: unknown): error is Error {
  return error instanceof Error && unavailableRecords.has(error);
}
