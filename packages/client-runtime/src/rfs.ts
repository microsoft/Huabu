// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

import { CommanderError } from 'commander';

import {
  RFS_HEADERS,
  RFS_SKILL_CLIENT_HEADER,
  agentTurnAcceptedSchema,
  inboxReceiptSchema,
  spaceQueryResponseSchema,
} from '@huabu/shared';
import { serviceParamsSchema } from '@huabu/shared/service-package';

import {
  createRfsProgram,
  segment,
  type InputOptions,
  type ExecuteOptions,
  type DownloadOptions,
  type SnapshotOptions,
  type UploadOptions,
} from './rfs-cli.js';
import { installServicePackage } from './rfs-service.js';

const SKILL_CLIENT_HEADERS = { [RFS_SKILL_CLIENT_HEADER]: 'rfs-cli' };

function header(value: string, name: string): string {
  if (!value || /[^\x20-\x7e\x80-\xff]/.test(value))
    throw new Error(`${name} is not a safe HTTP header value`);
  return value;
}
function connection(env: NodeJS.ProcessEnv) {
  const token = env.HUABU_RFS_TOKEN?.trim() || env.AGENTLET_TOKEN;
  if (!env.HUABU_RFS_URL || !token)
    throw new Error('HUABU_RFS_URL and a reachback credential are required');
  let url: URL;
  try {
    url = new URL(env.HUABU_RFS_URL);
  } catch {
    throw new Error('HUABU_RFS_URL must be an HTTP(S) base URL');
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error(
      'HUABU_RFS_URL must be an HTTP(S) base URL without credentials, query or fragment',
    );
  return {
    base: url.href.replace(/\/+$/, ''),
    headers: {
      Authorization: header(`Bearer ${token}`, 'HUABU_RFS_TOKEN'),
    },
  };
}
async function input(
  values: InputOptions,
  stdin: Readable,
  jsonOnly: boolean,
  signal: AbortSignal,
) {
  const names = ['json', 'jsonFile', 'text', 'textFile'] as const;
  const selected = names.filter((name) => values[name] !== undefined);
  const [name] = selected;
  if (selected.length !== 1 || name === undefined)
    throw new Error(
      'Provide exactly one input: --json, --json-file, --text or --text-file',
    );
  if (jsonOnly && !name.startsWith('json'))
    throw new Error('This command requires a JSON input source');
  const value = values[name];
  if (value === undefined) throw new Error('Input source is missing');
  const bytes = name.endsWith('File')
    ? value === '-'
      ? await collect(stdin, signal)
      : await readFile(value)
    : Buffer.from(value);
  return {
    bytes,
    contentType: name.startsWith('json') ? 'application/json' : 'text/plain',
  };
}
async function collect(stream: Readable, signal: AbortSignal): Promise<Buffer> {
  const chunks: Buffer[] = [];
  await pipeline(
    stream,
    new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(Buffer.from(chunk));
        callback();
      },
    }),
    { signal },
  );
  return Buffer.concat(chunks);
}
async function deliver(
  response: Response,
  destination: Writable,
  end: boolean,
  maximumBytes = Infinity,
  onChunk?: (received: number) => void,
  prefix = '',
) {
  async function* bytes() {
    const reader = response.body?.getReader();
    let received = 0;
    try {
      if (prefix) {
        const bytes = Buffer.from(prefix);
        received += bytes.byteLength;
        if (received > maximumBytes)
          throw new Error('Service archive exceeds download size limit');
        onChunk?.(received);
        yield bytes;
      }
      while (reader) {
        const result = await reader.read();
        if (result.done) return;
        received += result.value.byteLength;
        if (received > maximumBytes)
          throw new Error('Service archive exceeds download size limit');
        onChunk?.(received);
        yield result.value;
      }
    } finally {
      if (reader) {
        try {
          await reader.cancel();
        } finally {
          reader.releaseLock();
        }
      }
    }
  }
  await pipeline(Readable.from(bytes()), destination, { end });
}

async function readAcceptance(response: Response, threadId: string) {
  if (
    !response.headers.get('content-type')?.includes('text/event-stream') ||
    !response.body
  ) {
    throw new Error('Expected an Agent acceptance event stream');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) throw new Error('Stream ended without confirmed acceptance');
      buffer += decoder.decode(value, { stream: true });
      let separator: RegExpExecArray | null;
      while ((separator = /\r?\n\r?\n/.exec(buffer))) {
        const frame = buffer.slice(0, separator.index);
        buffer = buffer.slice(separator.index + separator[0].length);
        if (frame.length > 65536)
          throw new Error('Agent event exceeds size limit');
        let type = '';
        const data = [];
        for (const line of frame.split(/\r?\n/)) {
          if (line.startsWith('event:')) type = line.slice(6).trim();
          if (line.startsWith('data:'))
            data.push(line.slice(5).replace(/^ /, ''));
        }
        if (type === 'accepted') {
          const acceptance = agentTurnAcceptedSchema.parse(
            JSON.parse(data.join('\n')),
          );
          if (acceptance.threadId !== threadId) {
            throw new Error(
              'Acceptance Thread does not match the requested Thread',
            );
          }
          return acceptance;
        }
        if (['error', 'done', 'end'].includes(type)) {
          throw new Error(`Agent emitted ${type} before confirmed acceptance`);
        }
      }
      if (buffer.length > 65536)
        throw new Error('Agent event exceeds size limit');
    }
  } finally {
    try {
      await reader.cancel();
    } finally {
      reader.releaseLock();
    }
  }
}

function downloadRevision(response: Response): string | undefined {
  const etag = response.headers.get('etag');
  if (!etag) return undefined;
  const strong = etag.startsWith('W/') ? etag.slice(2) : etag;
  return strong.startsWith('"') && strong.endsWith('"')
    ? strong.slice(1, -1)
    : strong;
}

function downloadMetadata(response: Response) {
  const length = response.headers.get('content-length');
  const size = length === null ? undefined : Number(length);
  const revision = downloadRevision(response);
  const contentType = response.headers.get('content-type');
  const id = response.headers.get(RFS_HEADERS.nodeId);
  const type = response.headers.get(RFS_HEADERS.nodeType);
  const label = response.headers.get(RFS_HEADERS.nodeLabel);
  const src = response.headers.get(RFS_HEADERS.src);
  const edges = response.headers.get(RFS_HEADERS.edges);
  const basis = response.headers.get(RFS_HEADERS.basis);
  const node =
    id && type
      ? {
          id,
          type,
          ...(label === null ? {} : { label: decodeURIComponent(label) }),
          ...(src === null ? {} : { src }),
          ...(edges === null ? {} : { edges: JSON.parse(edges) as unknown }),
        }
      : undefined;
  return {
    ...(size !== undefined && Number.isSafeInteger(size) && size >= 0
      ? { size }
      : {}),
    ...(revision === undefined ? {} : { revision }),
    ...(basis === null ? {} : { basis }),
    ...(contentType === null ? {} : { contentType }),
    ...(node === undefined ? {} : { node }),
  };
}

function cliErrorBody(body: string): string {
  return body
    .replace('curl -fsS "$HUABU_RFS_URL/skill"', 'huabu-rfs get-skill')
    .replace('curl -fsS \\"$HUABU_RFS_URL/skill\\"', 'huabu-rfs get-skill');
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The top-level string field of a JSON object body, if it has one. */
function declaredField(bytes: Buffer, name: string): string | undefined {
  try {
    const value: unknown = JSON.parse(bytes.toString());
    if (value === null || typeof value !== 'object') return undefined;
    const field = (value as Record<string, unknown>)[name];
    return typeof field === 'string' ? field : undefined;
  } catch {
    return undefined;
  }
}

/** Whether an error body is the Server saying it cannot tell what happened. */
function outcomeUnknown(body: Buffer): boolean {
  return declaredField(body, 'code') === 'operation-outcome-unknown';
}

/**
 * How `execute` retries. Every attempt re-sends the same request id and the
 * same bytes, so the Server applies the request at most once.
 */
export interface ExecuteRetryPolicy {
  /** Most attempts, the first included. */
  attempts: number;
  /** Time allowed for all attempts and the waits between them. */
  budgetMs: number;
  /** Time allowed for one attempt. */
  attemptTimeoutMs: number;
  /** Wait before attempt 2, 3, …; the last entry repeats. */
  backoffMs: readonly number[];
}

/**
 * How `agent prompt` waits for a busy Agent. The Server refuses a prompt while
 * the Agent's current turn runs and starts nothing, so sending the same prompt
 * again later is safe.
 */
export interface BusyRetryPolicy {
  /** Time allowed for all attempts and the waits between them. */
  budgetMs: number;
  /** Wait before attempt 2, 3, …; the last entry repeats. */
  backoffMs: readonly number[];
}

const BUSY_RETRY: BusyRetryPolicy = {
  // A turn commonly runs for minutes; give up after ten.
  budgetMs: 600_000,
  backoffMs: [2000, 5000, 10_000, 20_000, 30_000],
};

/** Whether an error body is the Server refusing a prompt to a busy Agent. */
function threadBusy(status: number, body: string): boolean {
  return (
    status === 409 && declaredField(Buffer.from(body), 'code') === 'thread_busy'
  );
}

const EXECUTE_RETRY: ExecuteRetryPolicy = {
  attempts: 4,
  // An execute may import remote media before it writes; allow a slow one.
  budgetMs: 300_000,
  attemptTimeoutMs: 120_000,
  backoffMs: [1000, 2000, 4000],
};

function streamBody(source: Readable): ReadableStream<Uint8Array> {
  const iterator = source[Symbol.asyncIterator]();
  return new ReadableStream({
    async pull(controller) {
      const result = await iterator.next();
      if (result.done) controller.close();
      else if (typeof result.value === 'string')
        controller.enqueue(new Uint8Array(Buffer.from(result.value)));
      else if (result.value instanceof Uint8Array)
        controller.enqueue(new Uint8Array(result.value));
      else throw new Error('Upload input must contain bytes');
    },
    async cancel() {
      source.destroy();
      await iterator.return?.();
    },
  });
}

export interface RfsIO {
  env?: NodeJS.ProcessEnv;
  stdin?: Readable;
  stdout?: Writable;
  stderr?: Writable;
  signal?: AbortSignal;
  helpTimeoutMs?: number;
  /** Overrides for the `execute` retry policy. */
  executeRetry?: Partial<ExecuteRetryPolicy>;
  /** Overrides for how `agent prompt` waits for a busy Agent. */
  busyRetry?: Partial<BusyRetryPolicy>;
}

export async function runRfs(args: string[], io: RfsIO = {}): Promise<number> {
  const env = io.env ?? process.env;
  const stdin = io.stdin ?? process.stdin;
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const controller = new AbortController();
  const signal = io.signal
    ? AbortSignal.any([io.signal, controller.signal])
    : controller.signal;
  let mutation = false;
  let sent = false;
  /** Request id of the execute in flight, for the failure report. */
  let executeOperationId: string | undefined;
  let uploadStream: Readable | undefined;
  let temporary: string | undefined;
  const diagnostic = (message: string) =>
    stderr.write(`huabu-rfs: ${message}\n`);
  const event = (value: object) => stdout.write(`${JSON.stringify(value)}\n`);
  let code = 0;
  interface Request {
    path: string;
    method?: string;
    body?: RequestInit['body'];
    duplex?: 'half';
    headers?: Record<string, string>;
    mutation?: boolean;
    correlate?: boolean;
    download?: DownloadOptions;
    usage?: string;
    service?: { id: string; folder: string };
    acceptedThread?: string;
    queueOnly?: boolean;
    /** Send again while the Server answers that the target Agent is busy. */
    retryBusy?: boolean;
  }
  async function send(request: Request) {
    if (request.download && !request.download.output)
      throw new Error('--output must be nonempty');
    const config = connection(env);
    const headers: Record<string, string> = {
      ...config.headers,
      ...request.headers,
    };
    if (request.correlate) {
      if (env.HUABU_THREAD_ID !== undefined)
        headers['X-Huabu-Host-Thread-Id'] = header(
          env.HUABU_THREAD_ID,
          'HUABU_THREAD_ID',
        );
      else
        diagnostic(
          'HUABU_THREAD_ID is absent; proceeding without host-thread correlation.',
        );
    }
    mutation = request.mutation === true;
    sent = true;
    const attempt = () => {
      const init: RequestInit & { duplex?: 'half' } = {
        method: request.method ?? 'GET',
        headers,
        body: request.body,
        duplex: request.duplex,
        redirect: 'manual',
        signal:
          request.acceptedThread || request.queueOnly
            ? AbortSignal.any([signal, AbortSignal.timeout(60000)])
            : signal,
      };
      return fetch(`${config.base}${request.path}`, init);
    };
    let response = await attempt();
    if (request.retryBusy) {
      const policy = { ...BUSY_RETRY, ...io.busyRetry };
      const started = Date.now();
      for (let waits = 0; response.status === 409; waits += 1) {
        const refused = await response.clone().text();
        if (!threadBusy(response.status, refused)) break;
        const wait =
          policy.backoffMs[Math.min(waits, policy.backoffMs.length - 1)] ?? 0;
        if (Date.now() - started + wait >= policy.budgetMs) break;
        diagnostic(
          `The Agent is busy with another turn; sending again in ${Math.ceil(wait / 1000)}s.`,
        );
        await delay(wait, undefined, { signal });
        response = await attempt();
      }
    }
    const download = request.download;
    if (download && response.status === 304) {
      event({
        event: 'not_modified',
        output: resolve(download.output),
        ...downloadMetadata(response),
      });
      return;
    }
    if (!response.ok) {
      const body = cliErrorBody(
        Buffer.from(await response.arrayBuffer()).toString(),
      );
      if (download)
        diagnostic(`Download failed (status ${response.status}): ${body}`);
      else {
        stdout.write(body);
        diagnostic(
          `Request failed (status ${response.status}); response body is on stdout.`,
        );
      }
      code = 1;
      return;
    }
    if (request.queueOnly) {
      if (response.status !== 202) {
        await response.body?.cancel();
        throw new Error(
          'Server did not confirm Inbox admission; inspect the Inbox/history before resubmitting',
        );
      }
      const receipt = inboxReceiptSchema.safeParse(await response.json());
      if (!receipt.success)
        throw new Error(
          'Invalid Inbox receipt; inspect the Inbox/history before resubmitting',
        );
      stdout.write(`${JSON.stringify(receipt.data)}\n`);
    } else if (request.acceptedThread) {
      event(await readAcceptance(response, request.acceptedThread));
    } else if (response.ok && request.service) {
      const target = await installServicePackage(
        request.service.id,
        request.service.folder,
        (file, limit) =>
          deliver(
            response,
            createWriteStream(file, { flags: 'wx', mode: 0o600 }),
            true,
            limit,
          ),
        signal,
      );
      stdout.write(`${target}\n`);
    } else if (download) {
      const target = resolve(download.output);
      const metadata = downloadMetadata(response);
      if (metadata.size !== undefined)
        metadata.size += Buffer.byteLength(request.usage ?? '');
      temporary = await mkdtemp(join(dirname(target), '.huabu-rfs-'));
      let received = 0;
      event({
        event: 'download_started',
        output: target,
        ...metadata,
      });
      const progress = setInterval(() => {
        event({
          event: 'download_progress',
          output: target,
          received,
          ...('size' in metadata ? { size: metadata.size } : {}),
        });
      }, 5000);
      progress.unref();
      try {
        await deliver(
          response,
          createWriteStream(join(temporary, 'body'), { flags: 'wx' }),
          true,
          Infinity,
          (value) => {
            received = value;
          },
          request.usage,
        );
        await rename(join(temporary, 'body'), target);
      } finally {
        clearInterval(progress);
      }
      event({
        event: 'download_completed',
        output: target,
        received,
        ...metadata,
      });
    } else {
      if (response.ok && request.usage) stdout.write(request.usage);
      await deliver(response, stdout, false);
    }
    code = 0;
  }
  async function post(
    path: string,
    options: InputOptions,
    jsonOnly: boolean,
    correlate = false,
    acceptedThread?: string,
    retryBusy = false,
  ) {
    const source = await input(
      options,
      stdin,
      jsonOnly || options.noStart === true,
      signal,
    );
    await send({
      path,
      method: 'POST',
      body: new Uint8Array(source.bytes),
      headers: {
        'Content-Type': source.contentType,
        ...(options.noStart ? { 'X-Huabu-Agent-Start': 'false' } : {}),
        ...(options.queueOnly ? { 'X-Huabu-Agent-Queue-Only': 'true' } : {}),
        ...(acceptedThread ? { 'X-Huabu-Event-Mode': 'all' } : {}),
        // An Agent that is prompted learns from this whether its sender is
        // still reading the answer here or has already left.
        ...(path.startsWith('/agent')
          ? {
              'X-Huabu-Awaits-Answer':
                acceptedThread || options.queueOnly ? 'false' : 'true',
            }
          : {}),
      },
      mutation: path !== '/query',
      correlate,
      acceptedThread,
      queueOnly: options.queueOnly,
      retryBusy,
    });
  }
  const rerunAdvice = (operationId: string) => {
    diagnostic(`operation-id=${operationId}`);
    diagnostic(
      `Remote outcome may be unknown. Re-run the same command with --operation-id ${operationId} and the same input: it returns the original result if the request was applied, and applies it once if it was not. Do not resend without it.`,
    );
  };
  async function execute(options: ExecuteOptions) {
    const source = await input(options, stdin, true, signal);
    if (
      options.operationId !== undefined &&
      !UUID_PATTERN.test(options.operationId)
    )
      throw new Error('--operation-id must be a UUID');
    // The body is forwarded byte for byte, so the request id and basis
    // travel in headers. A body that names its own request id keeps it.
    const declared = declaredField(source.bytes, 'operationId');
    const operationId = (
      options.operationId ??
      declared ??
      randomUUID()
    ).toLowerCase();
    const config = connection(env);
    const headers: Record<string, string> = {
      ...config.headers,
      'Content-Type': source.contentType,
      ...(options.operationId !== undefined || declared === undefined
        ? { [RFS_HEADERS.operationId]: operationId }
        : {}),
      ...(options.basis === undefined
        ? {}
        : { [RFS_HEADERS.basis]: header(options.basis, '--basis') }),
    };
    if (env.HUABU_THREAD_ID !== undefined)
      headers['X-Huabu-Host-Thread-Id'] = header(
        env.HUABU_THREAD_ID,
        'HUABU_THREAD_ID',
      );
    else
      diagnostic(
        'HUABU_THREAD_ID is absent; proceeding without host-thread correlation.',
      );
    const policy = { ...EXECUTE_RETRY, ...io.executeRetry };
    const started = Date.now();
    mutation = true;
    executeOperationId = operationId;
    let failure = '';
    let unknownBody: Buffer | undefined;
    let attempt = 0;
    while (true) {
      attempt += 1;
      const remaining = policy.budgetMs - (Date.now() - started);
      const timeout = AbortSignal.timeout(
        Math.max(1, Math.min(policy.attemptTimeoutMs, remaining)),
      );
      unknownBody = undefined;
      try {
        sent = true;
        const response = await fetch(`${config.base}/execute`, {
          method: 'POST',
          headers,
          // The same buffered bytes on every attempt.
          body: new Uint8Array(source.bytes),
          redirect: 'manual',
          signal: AbortSignal.any([signal, timeout]),
        });
        const body = Buffer.from(await response.arrayBuffer());
        if (response.ok) {
          stdout.write(body);
          executeOperationId = undefined;
          code = 0;
          return;
        }
        if (response.status !== 503 || !outcomeUnknown(body)) {
          // A definite answer. A rejection is never retried.
          stdout.write(cliErrorBody(body.toString()));
          diagnostic(
            `Request failed (status ${response.status}); response body is on stdout.`,
          );
          executeOperationId = undefined;
          if (response.status >= 500) rerunAdvice(operationId);
          code = 1;
          return;
        }
        unknownBody = body;
        failure = 'the Server could not confirm the outcome (status 503)';
      } catch (error) {
        // A local interrupt is not a transport failure and is not retried.
        if (signal.aborted) throw error;
        failure = timeout.aborted
          ? 'no response in time'
          : error instanceof Error
            ? error.message
            : String(error);
      }
      const wait =
        policy.backoffMs[Math.min(attempt - 1, policy.backoffMs.length - 1)] ??
        0;
      if (
        attempt >= policy.attempts ||
        Date.now() - started + wait >= policy.budgetMs
      )
        break;
      diagnostic(
        `Attempt ${attempt} failed (${failure}); retrying with the same operation id.`,
      );
      await delay(wait, undefined, { signal });
    }
    if (unknownBody) stdout.write(cliErrorBody(unknownBody.toString()));
    diagnostic(
      `Request failed after ${attempt} attempt${attempt === 1 ? '' : 's'}: ${failure}.${unknownBody ? ' Response body is on stdout.' : ''}`,
    );
    executeOperationId = undefined;
    rerunAdvice(operationId);
    code = 1;
  }
  function serviceId(id: string) {
    const parsed = serviceParamsSchema.safeParse({ serviceId: id });
    if (!parsed.success) throw new Error('Invalid Service id');
    return parsed.data.serviceId;
  }
  async function liveHelp() {
    const plan = cli.liveHelp();
    const config = (() => {
      try {
        return connection(env);
      } catch (error) {
        diagnostic(
          `Live Server contract unavailable: ${error instanceof Error ? error.message : String(error)}. Local usage only.`,
        );
        return undefined;
      }
    })();
    if (!config) return;
    const helpSignal = AbortSignal.any([
      signal,
      AbortSignal.timeout(io.helpTimeoutMs ?? 3000),
    ]);
    for (const [path, skill, label] of [
      [plan.guide, true, 'Skill'],
      [plan.capability, false, 'operation contract'],
    ] as const) {
      if (!path) continue;
      try {
        const response = await fetch(`${config.base}${path}`, {
          headers: {
            ...config.headers,
            ...(skill ? SKILL_CLIENT_HEADERS : {}),
          },
          redirect: 'manual',
          signal: helpSignal,
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error(`HTTP ${response.status}`);
        }
        const text = await response.text();
        stdout.write(`\nLive ${label}\n${text}\n`);
      } catch (error) {
        diagnostic(
          `Live Server contract unavailable (${label}): ${error instanceof Error ? error.message : String(error)}. Live help may be incomplete; local usage remains available.`,
        );
      }
    }
  }
  const cli = createRfsProgram(
    {
      rootHelp: async () => {
        cli.program.outputHelp();
        await liveHelp();
      },
      getSkill: (id, usage, output) =>
        send({
          path: id ? `/skill/${segment(id)}` : '/skill',
          headers: SKILL_CLIENT_HEADERS,
          usage: id ? undefined : usage,
          download: output === undefined ? undefined : { output },
        }),
      query: (options) => post('/query', options, true),
      execute,
      result: (id) => {
        if (!UUID_PATTERN.test(id))
          throw new Error('Operation id must be a UUID');
        return send({ path: `/execute/${id.toLowerCase()}` });
      },
      download: async (id, options) => {
        const url = `/download/${id.split('/').map(segment).join('/')}`;
        await send({
          path: url,
          download: options,
          headers:
            options.ifRevision === undefined
              ? undefined
              : {
                  'If-None-Match': header(
                    JSON.stringify(options.ifRevision),
                    '--if-revision',
                  ),
                },
        });
      },
      upload: async (filename, options: UploadOptions) => {
        if (options.delete) {
          if (options.file !== undefined) {
            throw new Error('--delete cannot be combined with --file');
          }
          if (!filename) {
            throw new Error('--delete requires an explicit <filename>');
          }
          await send({
            path: `/upload/${segment(filename)}`,
            method: 'DELETE',
            mutation: true,
          });
          return;
        }
        const file = options.file;
        if (!file) throw new Error('Upload requires --file <path>');
        if (file === '-' && !filename) {
          throw new Error(
            'Uploading from stdin (--file -) requires an explicit [filename]',
          );
        }
        const resolvedName = filename ?? basename(file);
        const path = `/upload/${segment(resolvedName)}`;
        uploadStream = file === '-' ? stdin : createReadStream(file);
        if (file !== '-') await once(uploadStream, 'open');
        await send({
          path,
          method: 'POST',
          body: streamBody(uploadStream),
          duplex: 'half',
          headers: { 'Content-Type': 'application/octet-stream' },
          mutation: true,
        });
      },
      snapshot: async (nodeIds: string[], options: SnapshotOptions) => {
        if (!options.outDir) throw new Error('--out-dir must be nonempty');
        for (const id of nodeIds) segment(id);

        let maxPixels: number | undefined;
        if (options.maxPixels !== undefined) {
          maxPixels = Number(options.maxPixels);
          if (
            !Number.isInteger(maxPixels) ||
            maxPixels < 64 ||
            maxPixels > 4096
          ) {
            throw new Error(
              '--max-pixels must be an integer between 64 and 4096',
            );
          }
        }

        let padding: number | undefined;
        if (options.padding !== undefined) {
          padding = Number(options.padding);
          if (!Number.isInteger(padding) || padding < 0 || padding > 128) {
            throw new Error('--padding must be an integer between 0 and 128');
          }
        }

        const strokeSubsets = (options.strokeSubset ?? []).map((spec) => {
          const colon = spec.indexOf(':');
          if (colon <= 0) {
            throw new Error(
              '--stroke-subset must have the form <nodeId>:<strokeId1,strokeId2,...>',
            );
          }
          const nodeId = spec.slice(0, colon).trim();
          const strokeIds = spec
            .slice(colon + 1)
            .split(',')
            .map((entry) => entry.trim())
            .filter(Boolean);
          if (!nodeId || strokeIds.length === 0) {
            throw new Error(
              '--stroke-subset must have the form <nodeId>:<strokeId1,strokeId2,...>',
            );
          }
          return { nodeId, strokeIds };
        });

        const config = connection(env);
        sent = true;
        const queryResponse = await fetch(`${config.base}/query`, {
          method: 'POST',
          headers: {
            ...config.headers,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            type: 'SNAPSHOT_NODES',
            nodeIds,
            ...(maxPixels !== undefined ? { maxPixels } : {}),
            ...(padding !== undefined ? { padding } : {}),
            ...(strokeSubsets.length > 0 ? { strokeSubsets } : {}),
          }),
          redirect: 'manual',
          signal,
        });
        if (!queryResponse.ok) {
          const body = cliErrorBody(
            Buffer.from(await queryResponse.arrayBuffer()).toString(),
          );
          stdout.write(body);
          diagnostic(
            `Request failed (status ${queryResponse.status}); response body is on stdout.`,
          );
          code = 1;
          return;
        }

        const parsed = spaceQueryResponseSchema.parse(
          await queryResponse.json(),
        );
        if (parsed.type !== 'SNAPSHOT_NODES') {
          throw new Error('Unexpected response for SNAPSHOT_NODES query');
        }

        const outDir = resolve(options.outDir);
        await mkdir(outDir, { recursive: true });
        const snapshots: Array<{
          src: string;
          output: string;
          width: number;
          height: number;
          originNodeIds: string[];
        }> = [];

        for (const item of parsed.result.snapshots) {
          const encodedSrc = segment(item.src);
          const dlResponse = await fetch(
            `${config.base}/download/${encodedSrc}`,
            {
              headers: config.headers,
              redirect: 'manual',
              signal,
            },
          );
          if (!dlResponse.ok) {
            const body = cliErrorBody(
              Buffer.from(await dlResponse.arrayBuffer()).toString(),
            );
            diagnostic(
              `Download failed (status ${dlResponse.status}): ${body}`,
            );
            code = 1;
            return;
          }
          const target = join(outDir, item.src);
          const snapTmp = await mkdtemp(join(outDir, '.huabu-rfs-'));
          try {
            const tmpBody = join(snapTmp, 'body');
            await deliver(
              dlResponse,
              createWriteStream(tmpBody, { flags: 'wx' }),
              true,
            );
            await rename(tmpBody, target);
          } finally {
            await rm(snapTmp, { recursive: true, force: true });
          }
          snapshots.push({
            src: item.src,
            output: target,
            width: item.width,
            height: item.height,
            originNodeIds: item.originNodeIds,
          });
        }

        stdout.write(`${JSON.stringify({ basis: parsed.basis, snapshots })}\n`);
        code = 0;
      },
      profiles: (options) =>
        send({
          path: options?.discover
            ? '/agent/profiles?discover=true'
            : '/agent/profiles',
          correlate: true,
        }),
      create: async (options) => {
        const hasFlagOverrides =
          options.model !== undefined || options.thoughtLevel !== undefined;
        if (!hasFlagOverrides) {
          await post('/agent', options, false, true);
          return;
        }
        const names = ['json', 'jsonFile', 'text', 'textFile'] as const;
        const selected = names.filter((name) => options[name] !== undefined);
        let payload: Record<string, unknown>;
        if (selected.length === 0 && options.noStart === true) {
          payload = {};
        } else {
          const source = await input(
            options,
            stdin,
            options.noStart === true,
            signal,
          );
          if (source.contentType === 'application/json') {
            let parsedJson: unknown;
            try {
              parsedJson = JSON.parse(source.bytes.toString('utf8'));
            } catch {
              throw new Error(
                'JSON input must be a valid JSON object when combined with --model or --thought-level',
              );
            }
            if (
              !parsedJson ||
              typeof parsedJson !== 'object' ||
              Array.isArray(parsedJson)
            ) {
              throw new Error(
                'JSON input must be a valid JSON object when combined with --model or --thought-level',
              );
            }
            payload = { ...(parsedJson as Record<string, unknown>) };
          } else {
            payload = { prompt: source.bytes.toString('utf8') };
          }
        }
        if (options.model !== undefined) payload.model = options.model;
        if (options.thoughtLevel !== undefined) {
          payload.thoughtLevel = options.thoughtLevel;
        }
        await send({
          path: '/agent',
          method: 'POST',
          body: new Uint8Array(Buffer.from(JSON.stringify(payload), 'utf8')),
          headers: {
            'Content-Type': 'application/json',
            ...(options.noStart ? { 'X-Huabu-Agent-Start': 'false' } : {}),
            'X-Huabu-Awaits-Answer': 'true',
          },
          mutation: true,
          correlate: true,
        });
      },
      prompt: (thread, options) =>
        post(
          `/agent/${segment(thread)}/prompt`,
          options,
          false,
          true,
          options.untilAccepted ? thread : undefined,
          true,
        ),
      title: async (nextTitle?: string) => {
        const currentThreadId = env.HUABU_THREAD_ID?.trim();
        if (!currentThreadId) {
          throw new Error('HUABU_THREAD_ID is required for agent title');
        }
        const path = `/agent/${segment(currentThreadId)}/title`;
        if (nextTitle === undefined) {
          await send({ path, correlate: true });
          return;
        }
        await send({
          path,
          method: 'PUT',
          body: JSON.stringify({ title: nextTitle }),
          headers: { 'Content-Type': 'application/json' },
          mutation: true,
          correlate: true,
        });
      },
      inbox: async (thread, options) => {
        const target = thread ?? env.HUABU_THREAD_ID?.trim();
        const base = `/agent/${segment(target)}/inbox`;
        const operations = [
          options.pause,
          options.resume,
          options.remove !== undefined,
          options.steer !== undefined,
        ].filter(Boolean);
        if (operations.length > 1)
          throw new Error('Choose at most one Inbox operation');
        if (options.remove !== undefined) {
          await send({
            path: `${base}/messages/${segment(options.remove)}`,
            method: 'DELETE',
            mutation: true,
            correlate: true,
          });
        } else if (options.steer !== undefined) {
          await send({
            path: `${base}/messages/${segment(options.steer)}/steer`,
            method: 'POST',
            mutation: true,
            correlate: true,
          });
        } else if (options.pause || options.resume) {
          await send({
            path: base,
            method: 'POST',
            body: JSON.stringify({
              operation: options.pause ? 'pause' : 'resume',
            }),
            headers: { 'Content-Type': 'application/json' },
            mutation: true,
            correlate: true,
          });
        } else await send({ path: base, correlate: true });
      },
      automation: async (operation, id, options) => {
        const target = options.thread ?? env.HUABU_THREAD_ID?.trim();
        const base = `/agent/${segment(target)}/inbox/automations`;
        if (operation === 'list') {
          if (id !== undefined)
            throw new Error('list does not take an automationId');
          await send({ path: base, correlate: true });
          return;
        }
        if (operation === 'create' || operation === 'update') {
          if ((operation === 'create') === (id !== undefined))
            throw new Error('create omits automationId; update requires it');
          const source = await input(options, stdin, true, signal);
          const value: unknown = JSON.parse(source.bytes.toString('utf8'));
          if (
            !value ||
            typeof value !== 'object' ||
            !('config' in value) ||
            !value.config ||
            typeof value.config !== 'object'
          )
            throw new Error(
              'Expected a versioned Automation object with config',
            );
          await send({
            path: id !== undefined ? `${base}/${segment(id)}` : base,
            method: id !== undefined ? 'PUT' : 'POST',
            body: JSON.stringify({
              ...value,
              config: { targetThreadId: target, ...value.config },
            }),
            headers: { 'Content-Type': 'application/json' },
            mutation: true,
            correlate: true,
          });
          return;
        }
        if (!['get', 'pause', 'resume', 'cancel'].includes(operation))
          throw new Error(
            'Expected list, create, get, update, pause, resume, or cancel',
          );
        const path = `${base}/${segment(id)}`;
        await send({
          path,
          method:
            operation === 'get'
              ? 'GET'
              : operation === 'cancel'
                ? 'DELETE'
                : 'POST',
          ...(operation === 'pause' || operation === 'resume'
            ? {
                body: JSON.stringify({ operation }),
                headers: { 'Content-Type': 'application/json' },
              }
            : {}),
          mutation: operation !== 'get',
          correlate: true,
        });
      },
      services: () => send({ path: '/services' }),
      serviceSkill: (id) => send({ path: `/services/${serviceId(id)}/skill` }),
      serviceManifest: (id) =>
        send({ path: `/services/${serviceId(id)}/manifest` }),
      serviceDownload: async (id, folder) => {
        if (!folder) throw new Error('--out-folder must be nonempty');
        const validId = serviceId(id);
        await send({
          path: `/download/services/${validId}.zip`,
          service: { id: validId, folder },
        });
      },
    },
    (text) => {
      stdout.write(text);
    },
  );
  try {
    try {
      await cli.program.parseAsync(args, { from: 'user' });
    } catch (error) {
      if (
        !(error instanceof CommanderError) ||
        error.code !== 'commander.helpDisplayed'
      )
        throw error;
      await liveHelp();
    }
    return code;
  } catch (error) {
    controller.abort();
    diagnostic(
      signal.aborted && io.signal?.aborted
        ? 'Local delivery interrupted; this does not cancel remote work.'
        : error instanceof Error
          ? error.message
          : String(error),
    );
    if (executeOperationId && sent) rerunAdvice(executeOperationId);
    else if (mutation && sent)
      diagnostic(
        'Remote outcome may be unknown. Inspect state before any further mutation; do not blindly resend.',
      );
    return io.signal?.aborted ? 130 : 1;
  } finally {
    if (uploadStream && uploadStream !== stdin) uploadStream.destroy();
    if (temporary) await rm(temporary, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  process.exitCode = await runRfs(process.argv.slice(2), {
    signal: controller.signal,
  });
  process.removeListener('SIGINT', interrupt);
  process.removeListener('SIGTERM', interrupt);
}
