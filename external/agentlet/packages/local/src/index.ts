#!/usr/bin/env node

import { createWriteStream } from 'node:fs';
import { parseCli } from './cli.js';
import { Agentlet } from './agentlet.js';
import { Logger } from './logger.js';
import { VaultUnavailableError } from './credential-vault.js';

const { options } = parseCli(process.argv);

let fileWriter: ((line: string) => void) | undefined;
if (options.logFile) {
  const stream = createWriteStream(options.logFile, { flags: 'a' });
  fileWriter = (line: string) => stream.write(line + '\n');
}

interface ParentPort {
  on(event: 'message', listener: (event: { data: unknown }) => void): void;
  postMessage(message: unknown): void;
}
const parentPort = (process as NodeJS.Process & { parentPort?: ParentPort })
  .parentPort;
const logger = new Logger(options.logLevel, fileWriter, (entry) => {
  const type =
    entry.event === 'daemon_ready'
      ? 'agentlet:ready'
      : entry.event === 'reconnecting'
        ? 'agentlet:reconnecting'
        : entry.event === 'authentication_failed'
          ? 'agentlet:authorization-required'
          : entry.event === 'credential_store_unavailable'
            ? 'agentlet:credential-store-unavailable'
            : entry.event === 'handshake_failed'
              ? 'agentlet:rejected'
              : entry.event === 'stopped'
                ? 'agentlet:stopped'
                : null;
  if (type)
    parentPort?.postMessage({
      type,
      ...(type === 'agentlet:ready' ? { agentletId: entry.agentletId } : {}),
      // Actionable, non-secret guidance for the embedding application.
      ...(type === 'agentlet:authorization-required' ||
      type === 'agentlet:credential-store-unavailable'
        ? { message: entry.message }
        : {}),
    });
});
let agentlet: Agentlet;
try {
  agentlet = new Agentlet(options, logger, parentPort);
} catch (error) {
  logger.error(
    error instanceof VaultUnavailableError
      ? 'credential_store_unavailable'
      : 'startup_failed',
    { message: error instanceof Error ? error.message : String(error) },
  );
  process.exit(1);
}

parentPort?.on('message', ({ data }) => {
  if (
    data &&
    typeof data === 'object' &&
    'type' in data &&
    data.type === 'agentlet:stop'
  ) {
    void agentlet.stop();
  } else if (
    data &&
    typeof data === 'object' &&
    'type' in data &&
    data.type === 'agentlet:force-stop'
  ) {
    void agentlet.forceStop();
  }
});

agentlet.start().catch((err) => {
  logger.error('fatal', {
    message: err instanceof Error ? err.message : String(err),
  });
  process.exit(1);
});
