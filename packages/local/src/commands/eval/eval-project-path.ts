import * as Effect from 'effect/Effect';
import { constants } from 'node:fs';
import { access, lstat, readdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { StoreError } from '@attest/core';

import { PROJECT_STORE_PATH } from '../../project/project-store-path.js';
import { LocalError, type LocalErrorCode } from '../../errors/index.js';
import { errnoCode } from '../../internal/errno-code.js';
import { runStoreError } from '../../store/internal/store-diagnostics.js';
import { openStore, type StoreScope } from '../../store/index.js';
import { resolveContainedPath } from '../../project/project-path.js';

type PrepareEvalProjectFileOptions = {
  allowAbsolute?: boolean;
  createDirectories?: boolean;
  errorCode: LocalErrorCode;
  message: string;
};

/**
 * Resolves one project-controlled file for eval state or output, creating missing parent
 * directories when asked. Every failure, including filesystem errors, becomes the caller's
 * error so no path detail beyond the configured value reaches the user.
 */
const prepareEvalProjectFile = Effect.fn('prepareEvalProjectFile')(function* (
  projectRoot: string,
  configuredPath: string,
  options: PrepareEvalProjectFileOptions,
) {
  const unsafe = (): LocalError =>
    new LocalError(options.errorCode, options.message, { path: configuredPath });

  return yield* resolveContainedPath(projectRoot, configuredPath, {
    allowAbsolute: options.allowAbsolute,
    createDirectories: options.createDirectories,
    expect: 'file',
    problem: unsafe,
  }).pipe(
    Effect.mapError((error) =>
      error instanceof LocalError
        ? error
        : new LocalError(options.errorCode, options.message, {
            path: configuredPath,
            cause: error,
          }),
    ),
  );
});

/** Keeps filesystem failures in the store's typed error channel. */
const boundaryCall = <A>(operation: () => Promise<A>) =>
  Effect.tryPromise({
    try: operation,
    catch: (cause) =>
      new StoreError('WRITE_FAILED', 'Eval store boundary operation failed.', { cause }),
  });

/** Inspects an optional entry without following symlinks. */
const statIfPresent = (path: string) =>
  boundaryCall(() => lstat(path)).pipe(
    Effect.catchIf(
      (error) => errnoCode(error.cause) === 'ENOENT',
      () => Effect.succeed(undefined),
    ),
  );

const legacyDirectoryName = /^\.attest-[a-f0-9-]{36}\.opening$/iu;

/** Stops before creating a new store when an earlier open moved the original store aside. */
const checkStrandedStore = Effect.fn('checkStrandedStore')(function* (projectRoot: string) {
  if ((yield* statIfPresent(join(projectRoot, dirname(PROJECT_STORE_PATH)))) !== undefined) return;

  const entries = yield* boundaryCall(() => readdir(projectRoot, { withFileTypes: true }));

  for (const entry of entries) {
    if (!entry.isDirectory() || !legacyDirectoryName.test(entry.name)) continue;

    const oldStore = yield* statIfPresent(
      join(projectRoot, entry.name, basename(PROJECT_STORE_PATH)),
    );

    if (oldStore?.isFile()) {
      return yield* Effect.fail(
        new LocalError(
          'run_failed',
          `A previous Attest run left its store in ${entry.name}. Rename ${entry.name} to .attest to restore it, then rerun the command.`,
          { path: entry.name },
        ),
      );
    }
  }
});

/** Opens the canonical store in place and verifies that its parent directory stayed put. */
const openEvalProjectStore = Effect.fn('openEvalProjectStore')(
  function* (projectRoot: string, owner: StoreScope) {
    yield* checkStrandedStore(projectRoot);

    const storePath = yield* prepareEvalProjectFile(projectRoot, PROJECT_STORE_PATH, {
      createDirectories: true,
      errorCode: 'run_failed',
      message: 'The eval run store is not a safe project file.',
    }).pipe(
      Effect.mapError((error) =>
        error.cause === undefined
          ? error
          : runStoreError(join(projectRoot, PROJECT_STORE_PATH), error),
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

export { openEvalProjectStore, prepareEvalProjectFile };
