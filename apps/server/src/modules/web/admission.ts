// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Admits at most `limit` holders at a time; the rest wait as bare promises.
 *
 * A caller takes a slot before it loads a payload, so what waits is a
 * function call, not the payload: a burst of large pages cannot pile up in
 * memory behind a busy worker.
 */
export class Admission {
  private active = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      // The slot is handed over still counted, so none can be taken meanwhile.
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    } else {
      this.active += 1;
    }
    try {
      return await task();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active -= 1;
    }
  }
}
