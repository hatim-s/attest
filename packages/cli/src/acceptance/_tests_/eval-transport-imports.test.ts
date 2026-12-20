import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseWithSchemaSync } from '@attest/contracts';
import * as Schema from 'effect/Schema';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/*
 * An eval loads only the transport its agent uses. A synchronous module hook records every file
 * Node loads, and every import with the module that asked for it, then writes both to a file when
 * the process exits. A synchronous file write survives exit; a large stderr write to a pipe can
 * be cut off on macOS. The checks name forbidden modules instead of counting files or timing, so
 * dependency updates and machine load do not move them.
 *
 * It runs the workspace build, which acceptance builds first, rather than the packed install: the
 * packed install copies dependencies into numbered folders, so their paths lose the package names
 * these patterns match.
 */
const CLI_ENTRY = fileURLToPath(new URL('../../../dist/cli.js', import.meta.url));

const LOAD_RECORDER = `
import { registerHooks } from 'node:module';
import { writeFileSync } from 'node:fs';
const loaded = new Set();
const imports = [];
registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    imports.push([context.parentURL ?? '', resolved.url]);
    return resolved;
  },
  load(url, context, next) { loaded.add(url); return next(url, context); },
});
process.on('exit', () =>
  writeFileSync(process.env.ATTEST_LOAD_LIST, JSON.stringify({ loaded: [...loaded], imports })),
);
`;

/** Executor modules under `dist/`; workspace packages resolve to `packages/executor`. */
const EXECUTOR_DIST = /\/(?:packages|@attest)\/executor\/dist\//u;

/**
 * Cleanup error classes and redaction that the CLI path classifies with. They import no
 * transport, so loading them does not load an adapter.
 */
const LIGHT_ADAPTER_MODULES = new Set([
  'adapters/http/redaction.js',
  'adapters/callback/callback-cleanup-error.js',
  'adapters/process/process-cleanup.js',
  'adapters/sandbox/sandbox-attempt-cleanup-error.js',
  'adapters/stream/stream-cleanup-error.js',
  'adapters/websocket/websocket-lifetime.js',
]);

/** Node modules only the HTTP, WebSocket and sandbox stacks import. */
const TRANSPORT_BUILTINS = ['node:https', 'node:tls', 'node:net', 'node:dns/promises'];

/** What the recorder writes: loaded URLs, and each import as its parent and resolved URL. */
const loadRecordSchema = Schema.Struct({
  loaded: Schema.Array(Schema.String),
  imports: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
});

type LoadRecord = typeof loadRecordSchema.Type;

type CommandResult = { exitCode: number | null; stdout: string; stderr: string };

let home = '';

let project = '';

let agentServer: Server | undefined;

/** Runs the built CLI in the test project, optionally under the load recorder. */
const runCli = async (argv: readonly string[], loadList?: string): Promise<CommandResult> => {
  const preload =
    loadList === undefined
      ? []
      : ['--import', `data:text/javascript,${encodeURIComponent(LOAD_RECORDER)}`];

  const child = spawn(process.execPath, ['--no-warnings', ...preload, CLI_ENTRY, ...argv], {
    cwd: project,
    env: { ...process.env, ATTEST_HOME: home, ATTEST_LOAD_LIST: loadList ?? '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));

  const exitCode = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });

  return { exitCode, stdout, stderr };
};

/** Runs one CLI setup command and fails with its output when it does not succeed. */
const setup = async (...argv: string[]): Promise<void> => {
  const result = await runCli(argv);
  expect(result, `attest ${argv.join(' ')}`).toMatchObject({ exitCode: 0 });
};

/** Runs one eval under the recorder and returns the loaded files and their importers. */
const recordEval = async (testId: string): Promise<LoadRecord> => {
  const loadList = join(home, `${testId}-loaded.json`);
  const result = await runCli(['eval', 'run', testId], loadList);
  expect(result, result.stderr).toMatchObject({ exitCode: 0 });

  const record: unknown = JSON.parse(await readFile(loadList, 'utf8'));

  return parseWithSchemaSync(loadRecordSchema, record);
};

/** Executor transport modules a run loaded, as paths under `executor/dist/`. */
const loadedTransports = (record: LoadRecord): string[] =>
  record.loaded.flatMap((url) => {
    const match = EXECUTOR_DIST.exec(url);

    if (match === null) return [];

    const path = url.slice(match.index + match[0].length);

    // The root entry re-exports every adapter, so loading it counts as loading them all.
    const transport =
      path === 'index.js' ||
      path === 'http-invoker.js' ||
      path === 'isolation/vercel.js' ||
      (path.startsWith('adapters/') && !LIGHT_ADAPTER_MODULES.has(path));

    return transport ? [path] : [];
  });

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'attest-transport-imports-'));
  project = join(home, 'project');
  await mkdir(project);

  // A native HTTP agent that answers every request with a passing envelope.
  agentServer = createServer((request, response) => {
    request.resume();
    request.once('end', () => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ protocol: 'attest.agent-invocation', output: 'policy' }));
    });
  });
  await new Promise<void>((resolve) => agentServer?.listen(0, '127.0.0.1', resolve));
  // SAFETY: listening on a numeric TCP port and IPv4 host returns AddressInfo.
  const { port } = agentServer.address() as AddressInfo;

  const envelope = JSON.stringify({ protocol: 'attest.agent-invocation', output: 'policy' });

  await setup('project', 'init', '.', '--name', 'imports', '--non-interactive');
  await setup('agent', 'add', 'echo', '--argv-json', JSON.stringify(['/bin/echo', envelope]));
  await setup('agent', 'add', 'web', '--native-http', `http://127.0.0.1:${port}/`);
  await setup('metric', 'add', 'exact', '--preset', 'output-contains', '--value', '"policy"');

  for (const [testId, agent] of [
    ['cli-smoke', 'echo'],
    ['http-smoke', 'web'],
  ] as const) {
    await setup('test', 'add', testId, '--agent', agent, '--metric', 'exact');
    await setup('test', 'case', 'add', testId, '--input', '"hello"', '--non-interactive');
  }
}, 60_000);

afterAll(async () => {
  agentServer?.closeAllConnections();
  await new Promise((resolve) => agentServer?.close(resolve));
  await rm(home, { force: true, recursive: true });
});

describe('eval transport imports', () => {
  it('runs a CLI agent without loading Ajv or any network transport', async () => {
    const record = await recordEval('cli-smoke');

    // The recorder saw the CLI invoker, so an empty list cannot pass by accident.
    expect(record.loaded.some((url) => url.endsWith('/executor/dist/cli-invoker.js'))).toBe(true);
    expect(loadedTransports(record)).toEqual([]);
    expect(record.loaded.filter((url) => /\/node_modules\/ajv\//u.test(url))).toEqual([]);
    expect(TRANSPORT_BUILTINS.filter((builtin) => record.loaded.includes(builtin))).toEqual([]);

    // The dashboard server the CLI registers still imports node:http2 until its command loads
    // lazily, so this names the importer instead of the module.
    expect(
      record.imports.filter(
        ([parent, url]) =>
          (url === 'node:http2' || url === 'node:tls') &&
          /\/(?:packages|@attest)\/(?:executor|runtime)\/dist\//u.test(parent),
      ),
    ).toEqual([]);
  }, 30_000);

  it('runs a native HTTP agent end to end with only the HTTP transport', async () => {
    const record = await recordEval('http-smoke');

    expect(loadedTransports(record)).toContain('http-invoker.js');
    expect(
      loadedTransports(record).filter((path) =>
        /^(?:index\.js$|adapters\/(?:websocket|stream|callback|sandbox|process)\/|isolation\/)/u.test(
          path,
        ),
      ),
    ).toEqual([]);
  }, 30_000);
});
