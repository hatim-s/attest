import * as Effect from 'effect/Effect';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { anchoredCall } from '../internal/open-anchored.js';

/** The project folder for run evidence, locks, journals and the cloud link. */
const STATE_DIRECTORY = '.attest';

/**
 * A missing folder needs no rule and an existing file is the user's own choice. A folder Attest
 * cannot write to is only being read, and that must keep working.
 */
const IGNORABLE_WRITE_FAILURES = new Set(['EACCES', 'EEXIST', 'ENOENT', 'EPERM', 'EROFS']);

/**
 * Tells git to ignore everything in a project's `.attest` folder, so `git add .` cannot commit run
 * evidence. Every place that creates the folder calls this, and so does the next use of a folder an
 * older version created. It never replaces a `.gitignore` that is already there.
 */
const ignoreStateDirectory = (directory: string) =>
  anchoredCall('writeFile', join(directory, '.gitignore'), () =>
    writeFile(join(directory, '.gitignore'), '*\n', { flag: 'wx' }),
  ).pipe(
    Effect.catch((error) =>
      IGNORABLE_WRITE_FAILURES.has(error.code ?? '') ? Effect.void : Effect.fail(error),
    ),
  );

/** Creates the folder that holds a run store. A `--store` path outside `.attest` gets no rule. */
const createStoreDirectory = Effect.fn('createStoreDirectory')(function* (directory: string) {
  yield* anchoredCall('mkdir', directory, () => mkdir(directory, { recursive: true }));

  if (basename(directory) === STATE_DIRECTORY) yield* ignoreStateDirectory(directory);
});

export { createStoreDirectory, ignoreStateDirectory, STATE_DIRECTORY };
