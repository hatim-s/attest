import * as Effect from 'effect/Effect';

import { diffRuns, type RunStore } from '@attest/core';

import {
  withProjectRunStore,
  type RunStoreLocation,
} from '../commands/run-store/project-run-store.js';
import { missingRun, resolveRunId } from '../commands/run-store/resolve-run-id.js';
import { withRunNotFound } from '../commands/run-store/run-not-found.js';

type CompareLocalRunsOptions = RunStoreLocation & {
  baseRunId: string;
  candidateRunId: string;
};

/** Resolves one side of the comparison, so a missing run names the id that was asked for. */
const findRunId = (store: RunStore, requested: string) =>
  withRunNotFound(
    () =>
      resolveRunId(store, requested).pipe(
        Effect.flatMap((id) => store.getRun(id)),
        Effect.map(({ id }) => id),
      ),
    () => missingRun(requested),
  );

/** Compares a consistent store snapshot without creating or migrating the source database. */
const compareLocalRuns = Effect.fn('compareLocalRuns')(function* (
  options: CompareLocalRunsOptions,
) {
  const diff = yield* withRunNotFound(
    () =>
      withProjectRunStore(options, (store) =>
        Effect.gen(function* () {
          const baseRunId = yield* findRunId(store, options.baseRunId);
          const candidateRunId = yield* findRunId(store, options.candidateRunId);

          return yield* diffRuns(store, baseRunId, candidateRunId);
        }),
      ),
    () => missingRun(options.baseRunId),
  );

  if (diff === undefined) return yield* missingRun(options.baseRunId);

  return diff;
});

export { compareLocalRuns, type CompareLocalRunsOptions };
