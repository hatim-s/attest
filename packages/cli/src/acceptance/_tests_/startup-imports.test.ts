import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  cliResultSchema,
  isJsonObject,
  isJsonValue,
  isString,
  parseWithSchemaSync,
} from '@attest/contracts';
import { describe, expect, it, onTestFinished } from 'vitest';

/*
 * Help and version build the command tree without running a command, so they must not load the
 * application. A synchronous module hook records every file Node loads and writes the list to a
 * file when the process exits; a synchronous file write survives exit, while a large stderr
 * write to a pipe can be cut off on macOS. The bin is a bundle, so each loaded chunk is expanded
 * to the modules it inlines through its source map, and the check names forbidden modules among
 * those rather than timing anything, so machine load does not move it.
 *
 * It runs the workspace build, which acceptance builds first. The packed install carries the same
 * `dist` files.
 */
const CLI_ENTRY = fileURLToPath(new URL('../../../dist/cli.js', import.meta.url));

const CLI_DIST = dirname(CLI_ENTRY);

/**
 * Help and version read the entry, eight shared chunks and the manifest: 10 files. The bound
 * leaves room for a few more chunks and fails if the bin stops being bundled, which loads hundreds.
 */
const MAX_STARTUP_FILES = 15;

const LOAD_RECORDER = `
import { registerHooks } from 'node:module';
import { writeFileSync } from 'node:fs';
const loaded = new Set();
registerHooks({ load(url, context, next) { loaded.add(url); return next(url, context); } });
process.on('exit', () => writeFileSync(process.env.ATTEST_LOAD_LIST, JSON.stringify([...loaded])));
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

/**
 * Lists the scripts the last bundle wrote. `dist` can also hold chunks from an older build that a
 * cache restore left behind; packing leaves those out, so the test ignores them too.
 */
const bundleScripts = async (): Promise<string[]> => {
  const list: unknown = JSON.parse(await readFile(join(CLI_DIST, 'cli-bundle.json'), 'utf8'));

  if (!isJsonValue(list) || !isJsonObject(list) || !Array.isArray(list.files)) {
    throw new Error('dist/cli-bundle.json lists no files.');
  }

  return list.files.flatMap((file) => (isString(file) && file.endsWith('.js') ? [file] : []));
};

/**
 * Finds the chunk a lazy local loader imports. Re-export entries such as `project/index.ts` emit
 * no code, so their source maps do not name them; the bundled loader call names the chunk instead.
 */
const loaderChunk = async (entry: string): Promise<string> => {
  const loader = new RegExp(
    `loadLocalModule\\(${JSON.stringify(entry)}, \\(\\) => import\\("\\./(cli-[a-z0-9]+\\.js)"\\)\\)`,
    'u',
  );

  const chunks: string[] = [];

  for (const file of await bundleScripts()) {
    const match = loader.exec(await readFile(join(CLI_DIST, file), 'utf8'));

    if (match?.[1] !== undefined) chunks.push(match[1]);
  }

  expect(chunks).toHaveLength(1);

  return chunks[0]!;
};

/**
 * Fails resolution of one chunk the way Node reports a missing file in a broken install. The
 * bundle inlines `@attest/local/project`, so its chunk stands in for the missing package.
 */
const missingChunk = (chunk: string) => `
import { registerHooks } from 'node:module';
registerHooks({
  resolve(specifier, context, next) {
    const result = next(specifier, context);
    if (!result.url.endsWith(${JSON.stringify(`/${chunk}`)})) return result;
    const error = new Error("Cannot find module '${chunk}'");
    error.code = 'ERR_MODULE_NOT_FOUND';
    throw error;
  },
});
`;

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

/** Runs the built CLI under the load recorder and returns every loaded file path. */
const loadedFiles = async (argv: readonly string[]): Promise<string[]> => {
  const { exitCode, home } = await runBuiltCli(argv, LOAD_RECORDER);
  expect(exitCode).toBe(0);

  const urls: unknown = JSON.parse(await readFile(join(home, 'loaded.json'), 'utf8'));
  expect(Array.isArray(urls)).toBe(true);

  return (Array.isArray(urls) ? urls : []).flatMap((url) =>
    isString(url) && url.startsWith('file:') ? [fileURLToPath(url)] : [],
  );
};

describe('CLI startup imports', () => {
  it.each([['--version'], ['--help'], ['eval', 'run', '--help']])(
    '%s loads no application module',
    async (...argv) => {
      const loaded = await loadedFiles(argv);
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

  it('names the adapter a broken install cannot load', async () => {
    const chunk = await loaderChunk('@attest/local/project');

    const { exitCode, stdout } = await runBuiltCli(
      ['list', 'agents', '--output', 'json'],
      missingChunk(chunk),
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
