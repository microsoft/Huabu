import { Command } from 'commander';
import { ENROLLMENT_CODE_ENV } from '@agentlet/protocol';
import { parseBootstrapEnv } from './bootstrap-env.js';
import type { CredentialStoreKind } from './credential-vault.js';

/** Key-bound device credential instead of a shared connection token. */
export interface DeviceAuthOptions {
  /** Host enrollment API base; its origin is signed into every proof. */
  enrollmentUrl: string;
  /** Protected store for the device key and refresh credential. */
  store: CredentialStoreKind;
  /** One-time code to redeem at startup, read from the environment. */
  enrollmentCode?: string;
}

export interface AgentletOptions {
  server: string;
  /** Shared connection token; empty when `deviceAuth` is set. */
  token: string;
  deviceAuth?: DeviceAuthOptions;
  reconnectMax: number;
  bufferLimit: number;
  heartbeat: number;
  allowInsecure: boolean;

  logLevel: 'debug' | 'info' | 'warn' | 'error';
  logFile?: string;

  agentletId?: string;
  maxAgents: number;
  bootstrapEnv?: Readonly<Record<string, string>>;
}

/** Result of parsing the generic `agentlet daemon` command. */
export type CliResult = { mode: 'daemon'; options: AgentletOptions };

function positiveSafeInteger(value: string, option: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${option} must be a positive safe integer`);
  }
  return parsed;
}

export function parseCli(argv: string[]): CliResult {
  const program = new Command();

  let result: CliResult | undefined;

  program
    .name('agentlet')
    .description(
      'A network adapter that makes any local ACP agent remotely accessible over WebSocket',
    );

  program
    .command('daemon')
    .description(
      'Run the agentlet daemon, bridging local ACP agents to a remote server over WebSocket',
    )
    .requiredOption('--server <url>', 'Remote server bridge endpoint (WSS URL)')
    .option(
      '--token <token>',
      'Authentication token (or set AGENTLET_TOKEN env var)',
    )
    .option(
      '--enrollment-url <url>',
      `Authenticate with a key-bound device credential from this host enrollment API instead of a token; a one-time code in ${ENROLLMENT_CODE_ENV} enrolls the device`,
    )
    .option(
      '--credential-store <store>',
      'Device credential store: secret-service (default) or parent-process',
      'secret-service',
    )
    .option(
      '--reconnect-max <seconds>',
      'Maximum reconnection backoff in seconds',
      '30',
    )
    .option(
      '--buffer-limit <count>',
      'Max messages buffered during disconnection',
      '1000',
    )
    .option('--max-agents <count>', 'Maximum concurrent agents', '10')
    .option(
      '--agentlet-id <id>',
      'Device identity reported to the host (defaults to the persisted device UUID)',
    )
    .option(
      '--log-level <level>',
      'Logging verbosity: debug, info, warn, error',
      'info',
    )
    .option(
      '--log-file <path>',
      'Path to write structured log output (JSON lines)',
    )
    .option(
      '--heartbeat <seconds>',
      'WebSocket ping interval in seconds (0 to disable)',
      '30',
    )
    .option(
      '--allow-insecure',
      'Allow ws:// (non-TLS) connections (local development only)',
      false,
    )
    .option(
      '--env-inject <KEY=VALUE>',
      'Opaque non-secret agent bootstrap value (repeatable)',
      (value: string, previous: string[]) => [...previous, value],
      [],
    )
    .action((opts) => {
      // Read once and remove, so no child process can inherit the code.
      const enrollmentCode = process.env[ENROLLMENT_CODE_ENV]?.trim();
      delete process.env[ENROLLMENT_CODE_ENV];
      let deviceAuth: DeviceAuthOptions | undefined;
      if (opts.enrollmentUrl) {
        if (
          opts.credentialStore !== 'secret-service' &&
          opts.credentialStore !== 'parent-process'
        ) {
          console.error(
            'Error: --credential-store must be secret-service or parent-process',
          );
          process.exit(1);
        }
        if (opts.token) {
          console.error(
            'Error: use either --enrollment-url or a token, not both',
          );
          process.exit(1);
        }
        // A device credential replaces the shared token entirely.
        delete process.env['AGENTLET_TOKEN'];
        deviceAuth = {
          enrollmentUrl: opts.enrollmentUrl,
          store: opts.credentialStore,
          ...(enrollmentCode ? { enrollmentCode } : {}),
        };
      }
      const token = deviceAuth
        ? ''
        : opts.token || process.env['AGENTLET_TOKEN'];
      if (!deviceAuth && !token) {
        console.error(
          'Error: --token is required (or set AGENTLET_TOKEN environment variable, or use --enrollment-url)',
        );
        process.exit(1);
      }

      result = {
        mode: 'daemon',
        options: {
          server: opts.server,
          token: token ?? '',
          ...(deviceAuth ? { deviceAuth } : {}),
          reconnectMax: positiveSafeInteger(
            opts.reconnectMax,
            '--reconnect-max',
          ),
          bufferLimit: parseInt(opts.bufferLimit, 10),
          heartbeat: parseInt(opts.heartbeat, 10),
          allowInsecure: opts.allowInsecure,
          logLevel: opts.logLevel as AgentletOptions['logLevel'],
          logFile: opts.logFile,
          agentletId: opts.agentletId?.trim() || undefined,
          maxAgents: positiveSafeInteger(opts.maxAgents, '--max-agents'),
          bootstrapEnv: parseBootstrapEnv(opts.envInject),
        },
      };
    });

  program.parse(argv);

  if (!result) {
    program.help();
    process.exit(1);
  }

  return result;
}
