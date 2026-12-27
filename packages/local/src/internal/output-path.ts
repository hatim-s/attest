import * as Effect from 'effect/Effect';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { LocalError } from '../errors/index.js';
import { isProjectPath, resolveContainedPath } from '../project/project-path.js';
import { ensureStateDirectoryFor } from '../project/state-directory.js';
import { errnoCode } from './errno-code.js';

const outputError = (path: string, cause?: unknown): LocalError =>
  new LocalError('output_write_failed', `Could not write output to ${path}.`, {
    path,
    cause,
    hint: 'Check free space and directory permissions, or pass a writable file path to --junit or --html.',
  });

/** Resolves an output file, allowing an explicit CLI path to leave the project. */
const prepareOutputFile = Effect.fn('prepareOutputFile')(function* (
  root: string,
  path: string,
  allowExternal: boolean,
) {
  const candidate = resolve(root, path);

  if (!allowExternal || isProjectPath(root, candidate)) {
    yield* ensureStateDirectoryFor(root, path).pipe(
      Effect.mapError((cause) => outputError(path, cause)),
    );

    return yield* resolveContainedPath(root, allowExternal ? candidate : path, {
      allowAbsolute: true,
      createDirectories: true,
      expect: 'file',
      problem: () => outputError(path),
    }).pipe(
      Effect.mapError((error) => (error instanceof LocalError ? error : outputError(path, error))),
    );
  }

  yield* Effect.tryPromise({
    try: async () => {
      await mkdir(dirname(candidate), { recursive: true, mode: 0o700 });

      try {
        const existing = await lstat(candidate);

        if (!existing.isFile()) throw outputError(path);
      } catch (error) {
        if (errnoCode(error) !== 'ENOENT') throw outputError(path, error);
      }
    },
    catch: (cause) => (cause instanceof LocalError ? cause : outputError(path, cause)),
  });

  return candidate;
});

/** Tests the atomic writer's sibling create and remove steps without touching the destination. */
const preflightOutputFile = (path: string, destination: string) =>
  Effect.tryPromise({
    try: async () => {
      const probe = join(dirname(destination), `.attest-output-${randomUUID()}.tmp`);
      await writeFile(probe, '', { flag: 'wx', mode: 0o600 });
      await unlink(probe);
    },
    catch: (cause) => outputError(path, cause),
  }).pipe(Effect.uninterruptible);

export { prepareOutputFile, preflightOutputFile };
