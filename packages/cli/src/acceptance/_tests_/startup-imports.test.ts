import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cliResultSchema, parseWithSchemaSync } from '@attest/contracts';
import { describe, expect, it, onTestFinished } from 'vitest';

/*
 * Help and version build the command tree without running a command, so they must not load the
 * application. A synchronous module hook records every file Node loads and writes the list to a
 * file when the process exits; a synchronous file write survives exit, while a large stderr
 * write to a pipe can be cut off on macOS. The check names forbidden modules rather than
 * counting files or timing, so dependency updates and machine load do not move it.
 *
 * It runs the workspace build, which acceptance builds first, rather than the packed install:
 * the packed install copies dependencies into numbered folders, so their paths lose the package
 * names these patterns match.
 */
const CLI_ENTRY = fileURLToPath(new URL('../../../dist/cli.js', import.meta.url));

const LOAD_RECORDER = `
import { registerHooks } from 'node:module';
import { writeFileSync } from 'node:fs';
const loaded = new Set();
registerHooks({ load(url, context, next) { loaded.add(url); return next(url, context); } });
process.on('exit', () => writeFileSync(process.env.ATTEST_LOAD_LIST, JSON.stringify([...loaded])));
`;

/** Fails resolution of one adapter the way Node reports a missing package in a broken install. */
const MISSING_PROJECT_ADAPTER = `
import { registerHooks } from 'node:module';
registerHooks({
  resolve(specifier, context, next) {
    if (specifier !== '@attest/local/project') return next(specifier, context);
    const error = new Error("Cannot find package '@attest/local/project'");
    error.code = 'ERR_MODULE_NOT_FOUND';
    throw error;
  },
});
`;

/** Store, server, dashboard, runtime and provider modules that only a running command needs. */
const FORBIDDEN_AT_STARTUP: readonly RegExp[] = [
  /\/node_modules\/(?:hono|@hono\/[^/]+|kysely|@libsql\/[^/]+|ajv|openai|@anthropic-ai\/[^/]+)\//u,
  // Workspace packages resolve to `packages/<name>`; an installed copy to `@attest/<name>`.
  /\/(?:packages|@attest)\/(?:runtime|api|web)\/dist\//u,
  // The process-independent lifecycle entry is shared by the error helpers the root renders with.
  /\/(?:packages|@attest)\/executor\/dist\/(?!lifecycle\.js$)/u,
];

type BuiltCliResult = { exitCode: number | null; home: string; stdout: string };

/** Runs the built CLI in a fresh home with one preload module and returns its exit and stdout. */
const runBuiltCli = async (argv: readonly string[], preload: string): Promise<BuiltCliResult> => {
  const home = await mkdtemp(join(tmpdir(), 'attest-startup-home-'));
  onTestFinished(() => rm(home, { force: true, recursive: true }));

  const args = [
    '--no-warnings',
    '--import',
    `data:text/javascript,${encodeURIComponent(preload)}`,
    CLI_ENTRY,
    ...argv,
  ];

  const env = { ...process.env, ATTEST_HOME: home, ATTEST_LOAD_LIST: join(home, 'loaded.json') };

  const child = spawn(process.execPath, args, {
    cwd: home,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
  child.stderr.resume();

  const exitCode = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });

  return { exitCode, home, stdout };
};

/** Runs the built CLI under the load recorder and returns every loaded file URL. */
const loadedModules = async (argv: readonly string[]): Promise<string[]> => {
  const { exitCode, home } = await runBuiltCli(argv, LOAD_RECORDER);
  expect(exitCode).toBe(0);

  const urls: unknown = JSON.parse(await readFile(join(home, 'loaded.json'), 'utf8'));
  expect(Array.isArray(urls)).toBe(true);

  return (Array.isArray(urls) ? urls : []).filter(
    (url): url is string => typeof url === 'string' && url.startsWith('file:'),
  );
};

describe('CLI startup imports', () => {
  it.each([['--version'], ['--help'], ['eval', 'run', '--help']])(
    '%s loads no application module',
    async (...argv) => {
      const loaded = await loadedModules(argv);

      // The recorder saw the entry and Commander, so an empty list cannot pass by accident.
      expect(loaded.some((url) => url.endsWith('/cli/dist/cli.js'))).toBe(true);
      expect(loaded.some((url) => url.includes('/node_modules/commander/'))).toBe(true);
      expect(
        loaded.filter((url) => FORBIDDEN_AT_STARTUP.some((pattern) => pattern.test(url))),
      ).toEqual([]);
    },
  );

  it('names the adapter a broken install cannot load', async () => {
    const { exitCode, stdout } = await runBuiltCli(
      ['list', 'agents', '--output', 'json'],
      MISSING_PROJECT_ADAPTER,
    );

    expect(exitCode).toBe(4);
    expect(parseWithSchemaSync(cliResultSchema, JSON.parse(stdout))).toMatchObject({
      ok: false,
      error: {
        code: 'internal_error',
        message: 'Could not load @attest/local/project.',
        hint: 'Reinstall Attest.',
      },
    });
  });
});
