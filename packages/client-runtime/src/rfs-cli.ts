// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { Command } from 'commander';

export interface InputOptions {
  json?: string;
  jsonFile?: string;
  text?: string;
  textFile?: string;
  noStart?: boolean;
  untilAccepted?: boolean;
  noWait?: boolean;
}

export interface AgentProfilesOptions {
  discover?: boolean;
}

export interface AgentCreateOptions extends InputOptions {
  model?: string;
  thoughtLevel?: string;
}

export interface ExecuteOptions extends InputOptions {
  operationId?: string;
  basis?: string;
}

export interface DownloadOptions {
  output: string;
  ifRevision?: string;
}

export interface UploadOptions {
  file?: string;
  delete?: boolean;
}

export interface SnapshotOptions {
  outDir: string;
  maxPixels?: string;
  padding?: string;
  strokeSubset?: string[];
}

export interface InboxOptions {
  pause?: boolean;
  resume?: boolean;
  remove?: string;
  steer?: string;
}

export interface AutomationOptions extends InputOptions {
  thread?: string;
}

export interface RfsActions {
  rootHelp: () => Promise<void>;
  getSkill: (
    id: string | undefined,
    usage: string,
    output?: string,
  ) => Promise<void>;
  query: (options: InputOptions) => Promise<void>;
  execute: (options: ExecuteOptions) => Promise<void>;
  result: (operationId: string) => Promise<void>;
  download: (id: string, options: DownloadOptions) => Promise<void>;
  upload: (
    filename: string | undefined,
    options: UploadOptions,
  ) => Promise<void>;
  snapshot: (nodeIds: string[], options: SnapshotOptions) => Promise<void>;
  profiles: (options?: AgentProfilesOptions) => Promise<void>;
  create: (options: AgentCreateOptions) => Promise<void>;
  prompt: (thread: string, options: InputOptions) => Promise<void>;
  title: (title?: string) => Promise<void>;
  inbox: (thread: string | undefined, options: InboxOptions) => Promise<void>;
  automation: (
    operation: string,
    id: string | undefined,
    options: AutomationOptions,
  ) => Promise<void>;
  services: () => Promise<void>;
  serviceSkill: (id: string) => Promise<void>;
  serviceManifest: (id: string) => Promise<void>;
  serviceDownload: (id: string, folder: string) => Promise<void>;
}

export function segment(value: string | undefined): string {
  if (!value || value === '.' || value === '..' || /[\\/\0]/.test(value))
    throw new Error(
      'Expected one nonempty logical path segment, not a URL or traversal',
    );
  return encodeURIComponent(value);
}

export function createRfsProgram(
  actions: RfsActions,
  write: (text: string) => void,
) {
  const guides = new Map<Command, string | null>();
  let helpCommand: Command | undefined;
  const program = new Command()
    .name('huabu-rfs')
    .description('Huabu RFS (optional Node client)')
    .exitOverride()
    .configureOutput({
      writeOut: write,
      // runRfs reports Commander errors without exiting the host process.
      writeErr: () => {},
    })
    .addHelpText(
      'after',
      '\nOperation response bodies and SSE are raw; exit 0 means delivery completed, not business success.\n' +
        'No redirects, reconnects or remote cancellation. Only execute retries, re-sending one request id.\n' +
        'Start with get-skill; use COMMAND --help for usage and live contracts when applicable.\n',
    );

  function guide(command: Command, id: string | null = null) {
    guides.set(command, id);
    command.on('beforeHelp', () => {
      helpCommand = command;
    });
    return command;
  }
  function inputs(command: Command, text: boolean) {
    command
      .option('--json <string>', 'Forward JSON bytes unchanged')
      .option(
        '--json-file <path>',
        'Read JSON bytes from a file, or - for stdin',
      );
    if (text)
      command
        .option('--text <string>', 'Forward plain text unchanged')
        .option(
          '--text-file <path>',
          'Read plain text from a file, or - for stdin',
        );
    return command;
  }
  guide(program, '').action(actions.rootHelp);
  const getSkill = guide(
    program
      .command('get-skill [skillId]')
      .description('Load root or focused Skill')
      .option(
        '--output <path>',
        'Save the guide atomically; report file metadata as NDJSON',
      ),
  );
  getSkill.action((id: string | undefined) =>
    actions.getSkill(
      id,
      program.helpInformation(),
      getSkill.opts<{ output?: string }>().output,
    ),
  );

  const operationHelp = [
    '-h, --help',
    'Show usage; --help TYPE loads one operation contract',
  ] as const;
  const query = guide(
    inputs(
      program.command('query').description('Send raw query JSON'),
      false,
    ).helpOption(...operationHelp),
  );
  query.action(() => actions.query(query.opts<InputOptions>()));
  const execute = guide(
    inputs(
      program
        .command('execute')
        .description(
          'Send raw execute JSON; retries a dropped connection under one request id',
        ),
      false,
    )
      .option(
        '--operation-id <uuid>',
        'Request id; default: a new one per invocation. Re-use the printed id to get the original result instead of executing twice',
      )
      .option(
        '--basis <token>',
        'Read version from a query, download or execute; stale structural edits are rejected',
      )
      .helpOption(...operationHelp),
  );
  execute.action(() => actions.execute(execute.opts<ExecuteOptions>()));
  guide(
    program
      .command('result <operationId>')
      .description(
        'Print the stored response of an earlier execute; never executes',
      ),
  ).action((id: string) => actions.result(id));
  const download = guide(
    program
      .command('download <id>')
      .description(
        'Download a node (<nodeId>) or artifact (<artifactKey>) and stream metadata/progress as NDJSON',
      )
      .requiredOption(
        '--output <path>',
        'Replace a local file only after a complete successful transfer',
      )
      .option(
        '--if-revision <revision>',
        'Keep the output file when its Huabu revision is unchanged',
      ),
  );
  download.action((id: string) =>
    actions.download(id, download.opts<DownloadOptions>()),
  );
  const upload = guide(
    program
      .command('upload [filename]')
      .description(
        'Upload a local file or stdin into Space artifacts and print {id, size}',
      )
      .option(
        '--file <path>',
        'File path, or - for stdin (stdin requires explicit [filename])',
      )
      .option('--delete', 'Delete a legacy staged upload'),
  );
  upload.action((filename: string | undefined) =>
    actions.upload(filename, upload.opts<UploadOptions>()),
  );
  const snapshot = guide(
    program
      .command('snapshot <nodeIds...>')
      .description(
        'Render image, sketch, or frame nodes into PNG files in --out-dir and print {basis, snapshots}',
      )
      .requiredOption(
        '--out-dir <dir>',
        'Directory where rendered PNG files are saved atomically',
      )
      .option(
        '--max-pixels <n>',
        'Longest-edge pixel cap for rendered PNGs (64..4096)',
      )
      .option('--padding <n>', 'Sketch raster padding in px (0..128)')
      .option(
        '--stroke-subset <spec>',
        'Filter one sketch to specific strokes (<nodeId>:<s1,s2,...>); repeatable',
        (value: string, previous: string[]) => [...previous, value],
        [],
      ),
  );
  snapshot.action((nodeIds: string[]) =>
    actions.snapshot(nodeIds, snapshot.opts<SnapshotOptions>()),
  );

  const agent = guide(
    program.command('agent').description('Create or continue an Agent'),
    'agents',
  );
  const profiles = guide(
    agent
      .command('profiles')
      .description('List available Profiles')
      .option(
        '--discover',
        'Probe uncached external Profiles to populate model and thought-level choices',
      ),
    'agents',
  );
  profiles.action(() =>
    actions.profiles(profiles.opts<AgentProfilesOptions>()),
  );
  const create = guide(
    inputs(
      agent
        .command('create')
        .description('Create an Agent and optionally start its first turn'),
      true,
    )
      .option('--no-start', 'Create idle; requires JSON or launch flags')
      .option(
        '--model <id>',
        'Override the Profile default model for this Agent Node',
      )
      .option(
        '--thought-level <level>',
        'Override the Profile default thought level / reasoning effort for this Agent Node',
      ),
    'agents',
  );
  create.action(() =>
    actions.create({
      ...create.opts<AgentCreateOptions>(),
      noStart: create.opts<{ start: boolean }>().start === false,
    }),
  );
  const prompt = guide(
    inputs(
      agent
        .command('prompt <threadId>')
        .description('Continue an existing conversation')
        .option(
          '--until-accepted',
          'Return a validated durable acceptance receipt within 60s, without waiting for the answer',
        )
        .option(
          '--no-wait',
          'Return a durable received receipt without waiting for execution or the answer',
        ),
      true,
    ),
    'agents',
  );
  prompt.action((thread: string) => {
    const options = {
      ...prompt.opts<InputOptions>(),
      noWait: prompt.opts<{ wait: boolean }>().wait === false,
    };
    if (options.noWait && options.untilAccepted)
      throw new Error('--no-wait and --until-accepted are mutually exclusive');
    return actions.prompt(thread, options);
  });
  const title = guide(
    agent
      .command('title [title]')
      .description(
        'Read the current conversation title, or set a new one when [title] is given',
      ),
    'agents',
  );
  title.action((nextTitle: string | undefined) => actions.title(nextTitle));

  const inbox = guide(
    agent
      .command('inbox [threadId]')
      .description(
        'Inspect a server Inbox; thread defaults to the current conversation',
      )
      .option('--pause', 'Pause consumption without stopping the current turn')
      .option('--resume', 'Resume consumption')
      .option('--remove <messageId>', 'Remove a waiting message')
      .option(
        '--steer <messageId>',
        'Deliver a waiting message now, injecting or interrupting the active turn',
      ),
    'agents',
  );
  inbox.action((thread: string | undefined) =>
    actions.inbox(thread, inbox.opts<InboxOptions>()),
  );
  const automation = guide(
    inputs(
      agent
        .command('automation <operation> [automationId]')
        .description(
          'Scheduled Messages: list, create, get, update, pause, resume, or cancel',
        )
        .option(
          '--thread <threadId>',
          'Target conversation; defaults to HUABU_THREAD_ID',
        ),
      false,
    ),
    'agents',
  );
  automation.action((operation: string, id: string | undefined) =>
    actions.automation(operation, id, automation.opts<AutomationOptions>()),
  );

  const service = guide(
    program
      .command('service')
      .description('Discover and download Service Packages'),
    'services',
  );
  guide(
    service
      .command('list')
      .description('List Services and masked availability'),
    'services',
  ).action(actions.services);
  guide(
    service.command('skill <id>').description('Read a Package Skill'),
    'services',
  ).action(actions.serviceSkill);
  guide(
    service
      .command('manifest <id>')
      .description('Read a Package Manifest without credentials'),
    'services',
  ).action(actions.serviceManifest);
  const serviceDownload = guide(
    service
      .command('download <id>')
      .description('Download and safely extract a Package without executing it')
      .requiredOption(
        '--out-folder <folder>',
        'Parent directory; creates FOLDER/ID and refuses existing targets',
      ),
    'services',
  );
  serviceDownload.action((id: string) =>
    actions.serviceDownload(
      id,
      serviceDownload.opts<{ outFolder: string }>().outFolder,
    ),
  );

  return {
    program,
    liveHelp() {
      if (!helpCommand) throw new Error('Help target was not selected');
      const name = helpCommand.name();
      if (!guides.has(helpCommand))
        throw new Error('Missing command help selection');
      const guideId = guides.get(helpCommand);
      let capability: string | undefined;
      if (name === 'query' || name === 'execute') {
        const operands = helpCommand.args.filter(
          (arg) => arg !== '--help' && arg !== '-h',
        );
        if (operands.length > 1)
          throw new Error('Help accepts at most one operation type');
        capability = operands[0]
          ? `/capabilities/${name === 'query' ? 'queries' : 'commands'}/${segment(operands[0])}`
          : '/capabilities';
      } else if (name === 'snapshot') {
        capability = '/capabilities/queries/SNAPSHOT_NODES';
      }
      return {
        guide:
          guideId === undefined || guideId === null
            ? undefined
            : guideId === ''
              ? '/skill'
              : `/skill/${guideId}`,
        capability,
      };
    },
  };
}
