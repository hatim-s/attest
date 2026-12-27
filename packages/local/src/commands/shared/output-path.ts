import * as Effect from 'effect/Effect';
import { randomUUID } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import {
  access,
  constants,
  lstat,
  mkdir,
  open,
  realpath,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join, normalize, relative, resolve, sep } from 'node:path';

import { LocalError, type CallerPath } from '../../errors/index.js';
import { errnoCode } from '../../internal/errno-code.js';
import { PROJECT_MANIFEST_FILE, discoverProject } from '../../project/discover-project.js';
import {
  resolveContainedPath,
  resolveExistingFolders,
  type ContainedPathProblem,
} from '../../project/project-path.js';

/** Names an output file in errors. */
type OutputPathOptions = {
  /** What the file is, as the error names it: `JUnit` or `report`. */
  label: string;
  /** What named the path: a flag, or the JSON Pointer of a request field. */
  source: CallerPath;
  /** A file the command reads, which the output may not replace. */
  input?: { path: string; kind: 'run store' | 'trace input' };
};

/** The path itself is not allowed. Another path repairs it, and trying again does not. */
const refusedPathError = ({ source }: OutputPathOptions, message: string, hint: string) =>
  new LocalError('output_path_invalid', message, { path: source, hint });

/** The path is allowed, but the disk did not let Attest check or write it. */
const outputWriteError = (
  { source }: OutputPathOptions,
  message: string,
  { hint, cause }: { hint?: string; cause: unknown },
) => new LocalError('output_write_failed', message, { path: source, hint, cause });

const symlinkError = (options: OutputPathOptions, path: string) =>
  refusedPathError(
    options,
    `The ${options.label} path ${path} is or goes through a symbolic link.`,
    'Pass the path of the real file.',
  );

const notFolderError = (options: OutputPathOptions, path: string) =>
  refusedPathError(
    options,
    `The ${options.label} path ${path} goes through a file as if it were a folder.`,
    `Pass a path in a folder, such as ${containedExample(path)}.`,
  );

const notFileError = (options: OutputPathOptions, path: string) =>
  refusedPathError(
    options,
    `The ${options.label} path ${path} is not a regular file.`,
    'Add a file name to the path.',
  );

/** What Attest keeps in a project: the manifest, the authored resources and the run store. */
const PROJECT_FILES = [PROJECT_MANIFEST_FILE, 'attest', '.attest'];

/** Suggests the same file name in a folder of the project. */
const containedExample = (path: string): string => {
  const name = basename(path.replaceAll('\\', '/'));

  return `artifacts/${name === '' || name === '..' || name === '.' ? 'output' : name}`;
};

const sameFile = (first: BigIntStats | undefined, second: BigIntStats | undefined): boolean =>
  first !== undefined &&
  second !== undefined &&
  first.dev === second.dev &&
  first.ino === second.ino;

/** Protects the input and the SQLite sidecar names even when those sidecars do not yet exist. */
const assertNotInputFile = Effect.fn('assertNotInputFile')(function* (
  outputPath: string,
  path: string,
  options: OutputPathOptions,
) {
  const { input } = options;

  if (input === undefined) return;

  const inspect = <A>(operation: () => Promise<A>) =>
    Effect.tryPromise({
      try: operation,
      catch: (cause) =>
        outputWriteError(
          options,
          `Could not check whether the ${options.label} path ${path} replaces ${input.path}.`,
          { hint: 'Pass another output path, or check access to both paths.', cause },
        ),
    }).pipe(
      Effect.catchIf(
        (error) => errnoCode(error.cause) === 'ENOENT' || errnoCode(error.cause) === 'ENOTDIR',
        () => Effect.succeed(undefined),
      ),
    );

  const fileIdentity = (file: string) => inspect(() => stat(file, { bigint: true }));

  const collision = refusedPathError(
    options,
    `The ${options.label} path ${path} belongs to the ${input.kind} at ${input.path}, so nothing may be written there.`,
    `Pass a different output path, such as ${containedExample(path)}.`,
  );

  const destination = yield* fileIdentity(outputPath);
  const source = yield* fileIdentity(input.path);

  if (outputPath === input.path || sameFile(destination, source)) return yield* collision;

  if (input.kind !== 'run store') return;

  // Looking up the store through the destination's spelling also handles case-insensitive disks.
  const companionStem = outputPath.replace(/-(?:wal|shm)$/iu, '');

  if (
    companionStem !== outputPath &&
    (companionStem === input.path || sameFile(yield* fileIdentity(companionStem), source))
  )
    return yield* collision;

  if (destination === undefined) return;

  const realInput = yield* inspect(() => realpath(input.path));

  for (const file of new Set([input.path, realInput ?? input.path])) {
    for (const suffix of ['-wal', '-shm']) {
      if (sameFile(destination, yield* fileIdentity(file + suffix))) return yield* collision;
    }
  }
});

/**
 * Refuses an output path that belongs to Attest, whoever named it: a result written over the
 * manifest, a resource or the run store would destroy the project. The project is the one that
 * holds the file, which need not be the one the command works on. Runs before missing folders are
 * created, so a refused path leaves none behind.
 */
const assertNotProjectFile = Effect.fn('assertNotProjectFile')(function* (
  outputPath: string,
  path: string,
  options: OutputPathOptions,
) {
  const location = yield* Effect.result(resolveExistingFolders(outputPath));

  // A folder that cannot be read fails with its own error once the file is prepared.
  if (location._tag === 'Failure') return;
  const { folder, path: resolvedPath } = location.success;
  const project = yield* Effect.result(discoverProject({ workingDirectory: folder }));

  if (project._tag === 'Failure') return;
  const [first = ''] = relative(project.success.root, resolvedPath).split(sep);

  // The default file systems of macOS and Windows ignore case.
  if (!PROJECT_FILES.includes(first.toLowerCase())) return;

  return yield* refusedPathError(
    options,
    `The ${options.label} path ${path} belongs to the Attest project, so nothing may be written there.`,
    `Pass a path outside ${PROJECT_FILES.join(', ')}, such as ${containedExample(path)}.`,
  );
});

/**
 * Resolves an output path that a person typed as a flag. It may point anywhere they can write, and
 * a relative path starts from the folder the command runs in. Only the final name is checked: the
 * folders above it are the person's own choice, and `/tmp` itself is a link on macOS. Missing
 * folders are created.
 */
const resolveTypedOutputPath = Effect.fn('resolveTypedOutputPath')(function* (
  workingDirectory: string,
  path: string,
  options: OutputPathOptions,
) {
  const requested = resolve(workingDirectory, path);

  const call = <A>(operation: () => Promise<A>) =>
    Effect.tryPromise({
      try: operation,
      catch: (cause) =>
        outputWriteError(options, `Could not write the ${options.label} file to ${requested}.`, {
          hint: 'Pass a path in a folder that you can write to.',
          cause,
        }),
    });

  yield* assertNotProjectFile(requested, path, options);
  yield* assertNotInputFile(requested, path, options);

  // What is there comes first, so a path that can never work is not reported as a failed write.
  const existing = yield* call(() => lstat(requested)).pipe(
    Effect.catch((error) => {
      const code = errnoCode(error.cause);

      if (code === 'ENOENT') return Effect.succeed(undefined);

      return Effect.fail(code === 'ENOTDIR' ? notFolderError(options, path) : error);
    }),
  );

  if (existing?.isSymbolicLink() === true) return yield* symlinkError(options, path);

  if (existing !== undefined && !existing.isFile()) return yield* notFileError(options, path);

  yield* call(async () => {
    await mkdir(dirname(requested), { recursive: true });
    await access(dirname(requested), constants.W_OK);
  });

  return requested;
});

/**
 * Resolves an output path that a request file named. People share such files, so the path must stay
 * inside the project and may not pass through a symlink. Missing folders are created.
 */
const resolveProjectOutputPath = Effect.fn('resolveProjectOutputPath')(function* (
  projectRoot: string,
  path: string,
  { flag, ...options }: OutputPathOptions & { flag: string },
) {
  const problem = (kind: ContainedPathProblem): LocalError => {
    if (kind === 'symlink') return symlinkError(options, path);

    if (kind === 'ancestor_not_directory') return notFolderError(options, path);

    if (kind === 'wrong_destination_type') return notFileError(options, path);

    return refusedPathError(
      options,
      `The ${options.label} path ${path} has to be inside the project folder, because it comes from a file.`,
      `Write a path such as ${containedExample(path)}. To write anywhere else, pass ${flag} <path> on the command line.`,
    );
  };

  const resolvePath = (createDirectories: boolean) =>
    resolveContainedPath(projectRoot, normalize(path), {
      allowAbsolute: true,
      createDirectories,
      expect: 'file',
      problem,
    }).pipe(
      Effect.mapError((error) =>
        error instanceof LocalError
          ? error
          : outputWriteError(options, `Could not write the ${options.label} file to ${path}.`, {
              cause: error,
            }),
      ),
    );

  const checked = yield* resolvePath(false);
  yield* assertNotProjectFile(checked, path, options);
  yield* assertNotInputFile(checked, path, options);

  return yield* resolvePath(true);
});

/** Bytes read from an existing file to recognize its format. */
const FORMAT_SAMPLE_BYTES = 4096;

/**
 * Refuses to replace an existing file of another kind. A path typed by mistake can name anything
 * the run reads, such as a request file or the agent's own code, and no list would cover it all.
 */
const assertReplaceableFile = Effect.fn('assertReplaceableFile')(function* (
  outputPath: string,
  isExpectedFormat: (start: string) => boolean,
  options: OutputPathOptions,
) {
  const start = yield* Effect.tryPromise({
    try: async () => {
      await using file = await open(outputPath, 'r');
      const { buffer, bytesRead } = await file.read({ buffer: Buffer.alloc(FORMAT_SAMPLE_BYTES) });

      return buffer.toString('utf8', 0, bytesRead);
    },
    catch: (cause) =>
      outputWriteError(
        options,
        `Could not read the file at ${outputPath} to check that it may be replaced.`,
        { hint: 'Pass another path, or delete the file first.', cause },
      ),
  }).pipe(
    Effect.catchIf(
      ({ cause }) => errnoCode(cause) === 'ENOENT',
      () => Effect.succeed(''),
    ),
  );

  if (start === '' || isExpectedFormat(start)) return;

  return yield* refusedPathError(
    options,
    `The file at ${outputPath} is not a ${options.label} file, so Attest does not replace it.`,
    `Pass another path, such as ${containedExample(outputPath)}, or delete the file first.`,
  );
});

/**
 * Creates and removes a file beside the destination, which is what writing it will do. A full disk
 * or a read-only folder then fails here, and the destination stays as it is.
 */
const preflightOutputFile = (outputPath: string, options: OutputPathOptions) =>
  Effect.tryPromise({
    try: async () => {
      const probe = join(dirname(outputPath), `.attest-output-${randomUUID()}.tmp`);
      await writeFile(probe, '', { flag: 'wx', mode: 0o600 });
      await unlink(probe);
    },
    catch: (cause) =>
      outputWriteError(options, `Could not write the ${options.label} file to ${outputPath}.`, {
        hint: `Check free space and directory permissions, or pass another path to ${options.source}.`,
        cause,
      }),
  }).pipe(Effect.uninterruptible);

export {
  assertNotInputFile,
  assertReplaceableFile,
  preflightOutputFile,
  resolveProjectOutputPath,
  resolveTypedOutputPath,
  type OutputPathOptions,
};
