import * as Effect from 'effect/Effect';
import { withReadonlyRunStoreFile } from '../commands/run-store/readonly-run-store.js';
import { missingRun } from '../commands/run-store/resolve-run-id.js';
import { withRunNotFound } from '../commands/run-store/run-not-found.js';

/** Reads one run from a read-only store; a missing store or run is `resource_not_found`. */
const readStoredRun = Effect.fn('readStoredRun')(function* (storePath: string, runId: string) {
  const run = yield* withReadonlyRunStoreFile(storePath, (store) =>
    withRunNotFound(
      () => store.getRun(runId),
      () => missingRun(runId),
    ),
  );

  if (run === undefined) return yield* missingRun(runId);

  return run;
});

export { readStoredRun };
