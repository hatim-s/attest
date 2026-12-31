import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { parseWithSchemaSync, stripStruct } from '@tasdiq/contracts';
import { LocalError } from '../../errors/index.js';
import { anchoredCall } from '../../internal/open-anchored.js';
import { withOperationCleanup } from '../../internal/operation-cleanup.js';
import { packageNameInPath } from './bundled-modules.js';
import { MetricBuildError } from './metric-build-error.js';

const BUILD_TIMEOUT_MS = 60_000;

const OUTPUT_FILE = 'metric.js';

const METAFILE = 'metafile.json';

/** Keeps Bun from reading the project's and the user's `bunfig.toml`. */
const NO_CONFIG = '--config=/dev/null';

/** The parts of Bun's metafile that say which files are in a build and what they import. */
const metafileSchema = stripStruct({
  inputs: Schema.Record(
    Schema.String,
    stripStruct({
      imports: Schema.Array(
        stripStruct({
          path: Schema.String,
          kind: Schema.String,
          external: Schema.optional(Schema.Boolean),
          /** The specifier as written, when it differs from `path`. */
          original: Schema.optional(Schema.String),
        }),
      ),
    }),
  ),
  outputs: Schema.Record(
    Schema.String,
    stripStruct({
      inputs: Schema.Record(Schema.String, stripStruct({ bytesInOutput: Schema.Finite })),
    }),
  ),
});

type BunMetafile = typeof metafileSchema.Type;

type BunBuild = {
  code: string;
  inputs: BunMetafile['inputs'];
  /** Bytes that each input adds to `code`. A file that tree shaking removed adds none. */
  bytesInOutput: ReadonlyMap<string, number>;
  /** Files that Bun wrote beside the JavaScript, such as a native addon. */
  assets: string[];
};

/** The Bun on this machine that runs and bundles metrics. */
type InstalledBun = { executable: string; version: string };

type BunRun = { stdout: string; stderr: string; errorCode?: string | number; timedOut: boolean };

/** Runs one Bun process to completion. A failure to start or a nonzero exit is part of the result. */
const runBun = (
  executable: string,
  arguments_: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
) =>
  Effect.promise(
    (signal) =>
      new Promise<BunRun>((resolve) => {
        execFile(
          executable,
          arguments_,
          {
            ...options,
            encoding: 'utf8',
            maxBuffer: 16 * 1024 ** 2,
            signal,
            timeout: BUILD_TIMEOUT_MS,
          },
          (error, stdout, stderr) =>
            resolve({
              stdout,
              stderr,
              errorCode: error === null ? undefined : (error.code ?? 'killed'),
              timedOut: error?.killed === true,
            }),
        );
      }),
  );

/**
 * Finds the Bun that runs the project's metrics. Its real path lets a build start without the
 * environment that a version manager's `bun` needs.
 */
const findBun = Effect.fn('findBun')(function* (root: string) {
  const { stdout, errorCode } = yield* runBun(
    'bun',
    [NO_CONFIG, '--no-env-file', '--print', '`${Bun.version} ${process.execPath}`'],
    { cwd: root, env: process.env },
  );

  const [, version, major, minor, executable] = /^((\d+)\.(\d+)\.\S+) (.+)$/mu.exec(stdout) ?? [];

  const hint = 'Install Bun 1.4 or newer from https://bun.com, then push again.';

  if (errorCode !== undefined || executable === undefined)
    return yield* new LocalError(
      'metric_infrastructure_failed',
      'Bun could not be started. Tasdiq needs it to bundle metrics that import a helper or a package.',
      { hint, retryable: false },
    );

  // An older Bun ignores flags that it does not know, including the ones that keep secrets out.
  if (Number(major) < 1 || (Number(major) === 1 && Number(minor) < 4))
    return yield* new LocalError(
      'metric_infrastructure_failed',
      `Bun ${version} is too old to bundle metrics.`,
      { hint, retryable: false },
    );

  return { executable, version: version! };
});

/** Turns Bun's error output into a failure that names the files and packages at fault. */
const describeBuildFailure = (root: string, script: string, stderr: string): MetricBuildError => {
  const packages = new Set<string>();

  const diagnostics = [
    ...stderr.matchAll(/^error: (.+)(?:\n\s+at (\S.*?)(?::(\d+):\d+)?$)?/gmu),
  ].map(([, message = '', file, line]) => {
    // Some of Bun's errors name no file, so the script itself stands in.
    if (file === undefined) return { message, source: script };
    const packageName = packageNameInPath(file);

    if (packageName !== undefined) packages.add(packageName);

    const path =
      packageName === undefined
        ? relative(root, file)
        : file.slice(file.lastIndexOf('node_modules/'));

    return { message, source: line === undefined ? path : `${path}:${line}` };
  });

  const culprit = packages.size === 0 ? '' : ` in package ${[...packages].join(', ')}`;

  return new MetricBuildError(script, `Bun reported an error${culprit}.`, {
    details: { diagnostics },
    hint: 'A cloud metric can use installed packages and its own files. Every import must name a module that is known before the metric runs.',
  });
};

type BuildOptions = { executable: string; root: string; script: string };

/**
 * Runs `bun build` once with tree shaking. The process gets no environment, macros and `.env` loading
 * are off, and it does not read `bunfig.toml`, which can define constants. The code can hold paths of
 * this machine, so callers check it.
 */
const buildOnce = Effect.fn('buildOnce')(function* (
  { executable, root, script }: BuildOptions,
  extraArguments: readonly string[],
) {
  const directory = yield* anchoredCall('mkdtemp', 'cloud/build', () =>
    mkdtemp(join(tmpdir(), 'tasdiq-metric-build-')),
  );

  const outputPath = join(directory, OUTPUT_FILE);
  const metafilePath = join(directory, METAFILE);

  return yield* withOperationCleanup(
    Effect.gen(function* () {
      const { stderr, errorCode, timedOut } = yield* runBun(
        executable,
        [
          NO_CONFIG,
          'build',
          script,
          '--target=node',
          '--format=esm',
          // `bun file.ts` prefers a package's `bun` entry, and a build must run the same code.
          '--conditions=bun',
          // Bun refuses its own module for the node target, but the cloud runtime has it.
          '--external',
          'bun',
          '--no-env-file',
          '--env=disable',
          '--no-macros',
          '--reject-unresolved',
          // Bun writes the absolute path of this machine otherwise. The cloud runs a script from `/`.
          `--define=__dirname:${JSON.stringify(`/${dirname(script)}`)}`,
          `--define=__filename:${JSON.stringify(`/${script}`)}`,
          `--outdir=${directory}`,
          `--entry-naming=${OUTPUT_FILE}`,
          `--metafile=${metafilePath}`,
          ...extraArguments,
        ],
        // Without this, Bun prefers a package's `development` entry, which `bun file.ts` does not.
        // The value itself does not reach the output.
        { cwd: root, env: { NODE_ENV: 'production' } },
      );

      if (timedOut)
        return yield* new MetricBuildError(
          script,
          `Bun did not finish within ${BUILD_TIMEOUT_MS / 1_000} seconds.`,
        );

      if (errorCode !== undefined) return yield* describeBuildFailure(root, script, stderr);

      const read = (path: string) => anchoredCall('readFile', path, () => readFile(path, 'utf8'));

      const code = yield* read(outputPath);
      const metafile = yield* read(metafilePath);

      const entries = yield* anchoredCall('readdir', directory, () => readdir(directory));

      // BOUNDARY: Bun's metafile is decoded by its schema before use.
      const { inputs, outputs } = yield* Effect.try({
        try: () => parseWithSchemaSync(metafileSchema, JSON.parse(metafile)),
        catch: (cause) =>
          new MetricBuildError(script, 'Tasdiq cannot read the build report of this Bun version.', {
            cause,
          }),
      });

      return {
        code,
        inputs,
        bytesInOutput: new Map(
          Object.values(outputs).flatMap((output) =>
            Object.entries(output.inputs).map(([key, input]) => [key, input.bytesInOutput]),
          ),
        ),
        assets: entries.filter((name) => name !== OUTPUT_FILE && name !== METAFILE),
      } satisfies BunBuild;
    }),
    anchoredCall('rm', 'cloud/build', () => rm(directory, { recursive: true, force: true })),
    'metric_infrastructure_failed',
  );
});

/** Reports whether two builds of a script found the same file for each import. */
const findSameFiles = (left: BunMetafile['inputs'], right: BunMetafile['inputs']): boolean =>
  Object.entries(left).every(([importer, { imports }]) => {
    const others = new Map(
      right[importer]?.imports.map(({ kind, path, original }) => [
        `${kind} ${original ?? path}`,
        path,
      ]),
    );

    return imports.every(({ kind, path, original }) => {
      const other = others.get(`${kind} ${original ?? path}`);

      return other === undefined || other === path;
    });
  });

/** Returns the settings that `bun file.ts` takes compiler options from when it runs in the project. */
const findCompilerSettings = (root: string): string =>
  ['tsconfig.json', 'jsconfig.json']
    .map((name) => join(root, name))
    .find((path) => existsSync(path)) ?? '/dev/null';

/** Bundles one metric script, with the nearest `tsconfig.json` of each file. */
const runBunBuild = (options: BuildOptions) => buildOnce(options, []);

/**
 * Bundles a script again with the compiler options that `bun file.ts` uses. The runtime takes those
 * from the project's own `tsconfig.json` only, but still finds imports through the nearest one of each
 * file. Bun's bundler uses one file for both. So this returns nothing when the project's file leads an
 * import elsewhere.
 */
const rebuildWithProjectOptions = Effect.fn('rebuildWithProjectOptions')(function* (
  options: BuildOptions,
  build: BunBuild,
) {
  const rebuilt = yield* Effect.result(
    buildOnce(options, [`--tsconfig-override=${findCompilerSettings(options.root)}`]),
  );

  return rebuilt._tag === 'Success' && findSameFiles(build.inputs, rebuilt.success.inputs)
    ? rebuilt.success
    : undefined;
});

export {
  findBun,
  rebuildWithProjectOptions,
  runBunBuild,
  type BunBuild,
  type BunMetafile,
  type InstalledBun,
};
