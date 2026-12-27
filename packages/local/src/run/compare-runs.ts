import { reportRunStoreHistory, type RunHistoryNotice } from './reconcile-interrupted-runs.js';
import * as Effect from 'effect/Effect';
import { resolve } from 'node:path';

import { diffRuns } from '@attest/core';

import { PROJECT_STORE_PATH } from '../project/project-store-path.js';
import { withReadonlyRunStoreFile } from '../commands/run-store/readonly-run-store.js';
import { resolveRunId } from '../commands/run-store/resolve-run-id.js';
import { withRunNotFound } from '../commands/run-store/run-not-found.js';
import { LocalError } from '../errors/index.js';

type CompareLocalRunsOptions = {
  onRepair?: RunHistoryNotice;
  baseRunId: string;
  candidateRunId: string;
  storePath?: string;
  workingDirectory: string;
};

/** Compares a consistent store snapshot after repairing interrupted run ownership. */
const compareLocalRuns = Effect.fn('compareLocalRuns')(function* (
  options: CompareLocalRunsOptions,
) {
  const configuredStorePath = options.storePath ?? PROJECT_STORE_PATH;
  const storePath = resolve(options.workingDirectory, configuredStorePath);

  yield* reportRunStoreHistory(storePath, options.onRepair);

  const diff = yield* withRunNotFound(
    () =>
      withReadonlyRunStoreFile(storePath, (store) =>
        Effect.gen(function* () {
          const baseRunId = yield* resolveRunId(store, options.baseRunId);
          const candidateRunId = yield* resolveRunId(store, options.candidateRunId);

          return yield* diffRuns(store, baseRunId, candidateRunId);
        }),
      ),
    (error) => new LocalError('resource_not_found', error.message, { cause: error }),
  );

  if (diff === undefined) {
    return yield* Effect.fail(
      new LocalError('resource_not_found', 'The run store does not exist.', {
        path: storePath,
      }),
    );
  }

  return diff;
});

export { compareLocalRuns, type CompareLocalRunsOptions };
