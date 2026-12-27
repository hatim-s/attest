import * as Effect from 'effect/Effect';
import { access, constants, lstat, mkdir } from 'node:fs/promises';
import { basename, dirname, normalize, resolve } from 'node:path';

import { LocalError } from '../../errors/index.js';
import { errnoCode } from '../../internal/errno-code.js';
import { resolveContainedPath, type ContainedPathProblem } from '../../project/project-path.js';

type OutputPathOptions = {
  /** What the file is, as the error names it: `JUnit` or `report`. */
  label: string;
};

const outputPathError = (message: string, path: string, hint?: string, cause?: unknown) =>
  new LocalError('output_write_failed', message, { path, hint, cause });

const symlinkError = (label: string, path: string) =>
  outputPathError(
    `The ${label} path ${path} is or goes through a symbolic link.`,
    path,
    'Pass the path of the real file.',
  );

const notFileError = (label: string, path: string) =>
  outputPathError(
    `The ${label} path ${path} is not a regular file.`,
    path,
    'Add a file name to the path.',
  );

/**
 * Resolves an output path that a person typed as a flag. It may point anywhere they can write, and
 * a relative path starts from the folder the command runs in. Only the final name is checked: the
 * folders above it are the person's own choice, and `/tmp` itself is a link on macOS. Missing
 * folders are created.
 */
const resolveTypedOutputPath = Effect.fn('resolveTypedOutputPath')(function* (
  workingDirectory: string,
  path: string,
  { label }: OutputPathOptions,
) {
  const outputPath = resolve(workingDirectory, path);

  const call = <A>(operation: () => Promise<A>) =>
    Effect.tryPromise({
      try: operation,
      catch: (cause) =>
        outputPathError(
          `Could not write the ${label} file to ${outputPath}.`,
          path,
          'Pass a path in a folder that you can write to.',
          cause,
        ),
    });

  yield* call(async () => {
    await mkdir(dirname(outputPath), { recursive: true });
    await access(dirname(outputPath), constants.W_OK);
  });

  const existing = yield* call(() => lstat(outputPath)).pipe(
    Effect.catch((error) =>
      errnoCode(error.cause) === 'ENOENT' ? Effect.succeed(undefined) : Effect.fail(error),
    ),
  );

  if (existing?.isSymbolicLink() === true) return yield* symlinkError(label, path);

  if (existing !== undefined && !existing.isFile()) return yield* notFileError(label, path);

  return outputPath;
});

/** Suggests the same file name in a folder of the project. */
const containedExample = (path: string): string => {
  const name = basename(path.replaceAll('\\', '/'));

  return `artifacts/${name === '' || name === '..' || name === '.' ? 'output' : name}`;
};

/**
 * Resolves an output path that a file named. People share project files, so such a path must stay
 * inside the project and may not pass through a symlink. Missing folders are created.
 */
const resolveProjectOutputPath = Effect.fn('resolveProjectOutputPath')(function* (
  projectRoot: string,
  path: string,
  { flag, label }: OutputPathOptions & { flag: string },
) {
  const problem = (kind: ContainedPathProblem): LocalError => {
    if (kind === 'symlink') return symlinkError(label, path);

    if (kind === 'ancestor_not_directory' || kind === 'wrong_destination_type')
      return notFileError(label, path);

    return outputPathError(
      `The ${label} path ${path} has to be inside the project folder, because it comes from a file.`,
      path,
      `Write a path such as ${containedExample(path)}. To write anywhere else, pass ${flag} <path> on the command line.`,
    );
  };

  return yield* resolveContainedPath(projectRoot, normalize(path), {
    allowAbsolute: true,
    createDirectories: true,
    expect: 'file',
    problem,
  }).pipe(
    Effect.mapError((error) =>
      error instanceof LocalError
        ? error
        : outputPathError(`Could not write the ${label} file to ${path}.`, path, undefined, error),
    ),
  );
});

export { resolveProjectOutputPath, resolveTypedOutputPath };
