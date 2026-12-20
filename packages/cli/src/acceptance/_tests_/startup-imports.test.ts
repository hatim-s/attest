import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it, onTestFinished } from 'vitest';

const execFileAsync = promisify(execFile);

/*
 * Help and version build the command tree without running a command, so they must not load the
 * application. A synchronous module hook records every file Node loads and prints the list when
 * the process exits. The check names forbidden modules rather than counting files or timing, so
 * dependency updates and machine load do not move it.
 *
 * It runs the workspace build, which acceptance builds first, rather than the packed install:
 * the packed install copies dependencies into numbered folders, so their paths lose the package
 * names these patterns match.
 */
const CLI_ENTRY = fileURLToPath(new URL('../../../dist/cli.js', import.meta.url));

const LOAD_RECORDER = `
import { registerHooks } from 'node:module';
const loaded = new Set();
registerHooks({ load(url, context, next) { loaded.add(url); return next(url, context); } });
process.on('exit', () => process.stderr.write('LOADED ' + JSON.stringify([...loaded]) + '\\n'));
`;

/** Store, server, dashboard, runtime and provider modules that only a running command needs. */
const FORBIDDEN_AT_STARTUP: readonly RegExp[] = [
  /\/node_modules\/(?:hono|@hono\/[^/]+|kysely|@libsql\/[^/]+|ajv|openai|@anthropic-ai\/[^/]+)\//u,
  // Workspace packages resolve to `packages/<name>`; an installed copy to `@attest/<name>`.
  /\/(?:packages|@attest)\/(?:runtime|api|web)\/dist\//u,
  // The process-independent lifecycle entry is shared by the error helpers the root renders with.
  /\/(?:packages|@attest)\/executor\/dist\/(?!lifecycle\.js$)/u,
];

/** Runs the built CLI under the load recorder and returns every loaded file URL. */
const loadedModules = async (argv: readonly string[]): Promise<string[]> => {
  const home = await mkdtemp(join(tmpdir(), 'attest-startup-home-'));
  onTestFinished(() => rm(home, { force: true, recursive: true }));

  const { stderr } = await execFileAsync(
    process.execPath,
    [
      '--no-warnings',
      '--import',
      `data:text/javascript,${encodeURIComponent(LOAD_RECORDER)}`,
      CLI_ENTRY,
      ...argv,
    ],
    { cwd: home, encoding: 'utf8', env: { ...process.env, ATTEST_HOME: home }, timeout: 30_000 },
  );

  const line = stderr.split('\n').find((entry) => entry.startsWith('LOADED '));
  expect(line).toBeDefined();
  const urls: unknown = JSON.parse(line?.slice('LOADED '.length) ?? '[]');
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
});
