import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it, onTestFinished } from 'vitest';

import { isJsonObject, isJsonValue, isString } from '@attest/contracts';

const execFileAsync = promisify(execFile);

/*
 * Help and version build the command tree without running a command, so they must not load the
 * application. A synchronous module hook records every file Node loads and prints the list when
 * the process exits. The bin is a bundle, so each loaded chunk is expanded to the modules it
 * inlines through its source map, and the check names forbidden modules among those rather than
 * timing anything, so machine load does not move it.
 *
 * It runs the workspace build, which acceptance builds first. The packed install carries the same
 * `dist` files.
 */
const CLI_ENTRY = fileURLToPath(new URL('../../../dist/cli.js', import.meta.url));

const CLI_DIST = dirname(CLI_ENTRY);

/**
 * Today help and version read the entry, seven shared chunks and the manifest. The bound leaves
 * room for a few more chunks and fails if the bin stops being bundled, which loads hundreds.
 */
const MAX_STARTUP_FILES = 15;

const LOAD_RECORDER = `
import { registerHooks } from 'node:module';
const loaded = new Set();
registerHooks({ load(url, context, next) { loaded.add(url); return next(url, context); } });
process.on('exit', () => process.stderr.write('LOADED ' + JSON.stringify([...loaded]) + '\\n'));
`;

/** Store, server, dashboard, runtime and provider modules that only a running command needs. */
const FORBIDDEN_AT_STARTUP: readonly RegExp[] = [
  /\/node_modules\/(?:hono|@hono\/[^/]+|kysely|@libsql\/[^/]+|ajv|openai|@anthropic-ai\/[^/]+|@tanstack\/[^/]+)\//u,
  // Source maps name workspace modules by their path under `packages/<name>/src`.
  /\/packages\/(?:runtime|api|web)\//u,
  // The process-independent lifecycle entry is shared by the error helpers the root renders with.
  /\/packages\/executor\/src\/(?!lifecycle\.ts$)/u,
];

/** Lists the source modules a bundled chunk inlines, as absolute paths, from its source map. */
const bundledSources = async (chunk: string): Promise<string[]> => {
  const map: unknown = JSON.parse(await readFile(`${chunk}.map`, 'utf8'));

  if (!isJsonValue(map) || !isJsonObject(map) || !Array.isArray(map.sources)) {
    throw new Error(`${chunk}.map lists no sources.`);
  }

  return map.sources.flatMap((source) =>
    isString(source) ? [resolve(dirname(chunk), source)] : [],
  );
};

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
      const loaded = (await loadedModules(argv)).map((url) => fileURLToPath(url));
      const chunks = loaded.filter((file) => dirname(file) === CLI_DIST && file.endsWith('.js'));
      const sources = (await Promise.all(chunks.map(bundledSources))).flat();

      // The recorder saw the entry, and the maps expand to Commander, so an empty list fails.
      expect(chunks).toContain(CLI_ENTRY);
      expect(sources.some((file) => file.includes('/node_modules/commander/'))).toBe(true);
      // Everything comes from the bundle: no installed package is resolved at startup.
      expect(loaded.filter((file) => file.includes('/node_modules/'))).toEqual([]);
      expect(loaded.length).toBeLessThanOrEqual(MAX_STARTUP_FILES);
      expect(
        sources.filter((file) => FORBIDDEN_AT_STARTUP.some((pattern) => pattern.test(file))),
      ).toEqual([]);
    },
  );
});
