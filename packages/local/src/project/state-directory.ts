import * as Effect from 'effect/Effect';
import { lstat, mkdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';

import { anchoredCall } from '../internal/open-anchored.js';

/** The project folder for run evidence, locks, journals and the cloud link. */
const STATE_DIRECTORY = '.attest';

/** The link between a project and its cloud copy, written alone or by a project transaction. */
const CLOUD_LINK_PATH = `${STATE_DIRECTORY}/cloud.json` as const;

/** An existing file is the user's own choice, and a folder Attest cannot write to is only read. */
const IGNORABLE_WRITE_FAILURES = new Set(['EACCES', 'EEXIST', 'EPERM', 'EROFS']);

/**
 * Creates a project's `.attest` folder and tells git to ignore everything in it, so `git add .`
 * cannot commit run evidence. Call it before the first write below the folder. A folder that an
 * older version created gets the rule too, and a `.gitignore` that is already there stays.
 */
const ensureStateDirectory = Effect.fn('ensureStateDirectory')(function* (root: string) {
  const directory = join(root, STATE_DIRECTORY);
  const inspect = anchoredCall('lstat', directory, () => lstat(directory));

  const metadata = yield* inspect.pipe(
    Effect.catch((error) =>
      error.code === 'ENOENT'
        ? anchoredCall('mkdir', directory, () => mkdir(directory, { mode: 0o700 })).pipe(
            // Another Attest process may create the folder between the two calls.
            Effect.catch((failure) =>
              failure.code === 'EEXIST' ? Effect.void : Effect.fail(failure),
            ),
            Effect.andThen(inspect),
          )
        : Effect.fail(error),
    ),
  );

  // A link could point outside the project. The contained path walk that follows rejects it.
  if (!metadata.isDirectory()) return;

  const ignoreFile = join(directory, '.gitignore');

  yield* anchoredCall('writeFile', ignoreFile, () =>
    writeFile(ignoreFile, '*\n', { flag: 'wx' }),
  ).pipe(
    Effect.catch((error) =>
      IGNORABLE_WRITE_FAILURES.has(error.code ?? '') ? Effect.void : Effect.fail(error),
    ),
  );
});

/** Prepares `.attest` when a path the user chose is inside it, and does nothing otherwise. */
const ensureStateDirectoryFor = (root: string, path: string) =>
  relative(root, resolve(root, path)).split(sep)[0] === STATE_DIRECTORY
    ? ensureStateDirectory(root)
    : Effect.void;

/** Creates the folder that holds a run store. A `--store` path outside `.attest` gets no rule. */
const createStoreDirectory = Effect.fn('createStoreDirectory')(function* (directory: string) {
  const isStateDirectory = basename(directory) === STATE_DIRECTORY;
  const parent = isStateDirectory ? dirname(directory) : directory;

  yield* anchoredCall('mkdir', parent, () => mkdir(parent, { recursive: true }));

  if (isStateDirectory) yield* ensureStateDirectory(parent);
});

export {
  CLOUD_LINK_PATH,
  createStoreDirectory,
  ensureStateDirectory,
  ensureStateDirectoryFor,
  STATE_DIRECTORY,
};
