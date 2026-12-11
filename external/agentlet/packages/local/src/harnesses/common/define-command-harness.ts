import {
  parseHarnessSessionPreferences,
  type HarnessLaunchOptions,
  type HarnessSessionPreferences,
} from '@agentlet/protocol';
import { compileTrustedCommand } from './compile-command.js';
import { discoverCommand } from './command-discovery.js';
import type { HarnessDefinition } from '../types.js';

export function defineCommandHarness(config: {
  id: string;
  displayName: string;
  command: string;
  acpArgs: readonly string[];
  autoApproveArgs?: readonly string[];
  autoApprovePosition?: 'before-acp' | 'after-acp';
  modelArgs?: (model: string) => readonly string[];
  thoughtLevelArgs?: (thoughtLevel: string) => readonly string[];
  installHint: string;
  probeVersion?: boolean;
}): HarnessDefinition {
  const supportsAutoApprove = config.autoApproveArgs !== undefined;
  return {
    id: config.id,
    displayName: config.displayName,
    installHint: config.installHint,
    capabilities: {
      customLaunchCommand: false,
      autoApprove: supportsAutoApprove,
    },
    discover: () =>
      discoverCommand(config.command, { probeVersion: config.probeVersion }),
    compile(
      options: HarnessLaunchOptions = {},
      sessionPreferencesInput?: HarnessSessionPreferences,
    ) {
      if (options.autoApprove && !supportsAutoApprove) {
        throw new Error(
          `Harness '${config.id}' does not support launch-time autoApprove`,
        );
      }
      const sessionPreferences = parseHarnessSessionPreferences(
        sessionPreferencesInput,
      );
      const approval = options.autoApprove
        ? (config.autoApproveArgs ?? [])
        : [];
      const args =
        config.autoApprovePosition === 'before-acp'
          ? [...approval, ...config.acpArgs]
          : [...config.acpArgs, ...approval];
      const applied: HarnessSessionPreferences = {};
      if (sessionPreferences?.model && config.modelArgs) {
        args.push(...config.modelArgs(sessionPreferences.model));
        applied.model = sessionPreferences.model;
      }
      if (sessionPreferences?.thoughtLevel && config.thoughtLevelArgs) {
        args.push(...config.thoughtLevelArgs(sessionPreferences.thoughtLevel));
        applied.thoughtLevel = sessionPreferences.thoughtLevel;
      }
      const compiled = compileTrustedCommand([config.command, ...args]);
      return Object.keys(applied).length > 0
        ? { ...compiled, appliedSessionPreferences: applied }
        : compiled;
    },
  };
}
