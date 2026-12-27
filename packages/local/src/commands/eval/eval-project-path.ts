import * as Effect from 'effect/Effect';
import { constants } from 'node:fs';
import { access, lstat } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { StoreError } from '@attest/core';

import { PROJECT_STORE_PATH } from '../../project/project-store-path.js';
import { LocalError } from '../../errors/index.js';
import { runStoreError } from '../../store/internal/store-diagnostics.js';
import { openStore, type StoreScope } from '../../store/index.js';
import { prepareProjectFile } from '../../project/project-path.js';

/** Keeps filesystem failures in the store's typed error channel. */
const boundaryCall = <A>(operation: () => Promise<A>) =>
  Effect.tryPromise({
    try: operation,
    catch: (cause) =>
      new StoreError('WRITE_FAILED', 'Eval store boundary operation failed.', { cause }),
  });

/** Opens the canonical store in place and verifies that its parent directory stayed put. */
const openEvalProjectStore = Effect.fn('openEvalProjectStore')(
  function* (projectRoot: string, owner: StoreScope) {
    const configuredPath = join(projectRoot, PROJECT_STORE_PATH);
    const unsafe = `The run store at ${configuredPath} needs a regular file inside a non-symlinked .attest directory. Move the entry blocking that path, then retry.`;

    const storePath = yield* prepareProjectFile(projectRoot, PROJECT_STORE_PATH, {
      createDirectories: true,
      errorCode: 'run_failed',
      message: unsafe,
    }).pipe(
      Effect.mapError((error) =>
        error.cause === undefined
          ? new LocalError('run_failed', unsafe, { path: configuredPath })
          : runStoreError(configuredPath, error),
      ),
    );

    const directory = dirname(storePath);

    const changed = () =>
      new LocalError('run_failed', 'The eval store directory changed during opening.', {
        path: storePath,
      });

    const before = yield* boundaryCall(() => lstat(directory, { bigint: true }));

    if (!before.isDirectory()) return yield* Effect.fail(changed());
    yield* boundaryCall(() => access(directory, constants.W_OK));
    const store = yield* openStore(storePath, owner);
    const after = yield* boundaryCall(() => lstat(directory, { bigint: true }));

    if (!after.isDirectory() || before.dev !== after.dev || before.ino !== after.ino)
      return yield* Effect.fail(changed());

    return store;
  },
  (effect, projectRoot) =>
    effect.pipe(
      Effect.mapError((error) =>
        error instanceof StoreError
          ? runStoreError(join(projectRoot, PROJECT_STORE_PATH), error)
          : error,
      ),
    ),
);

export { openEvalProjectStore };
