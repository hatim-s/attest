import * as Effect from 'effect/Effect';
import { withReadonlyRunStoreFile } from '../commands/run-store/readonly-run-store.js';
import { missingRun, resolveRun } from '../commands/run-store/resolve-run.js';
import type { CallerPath } from '../errors/index.js';

/** Reads one run from a store file without changing it; a missing store has no runs. */
const readStoredRun = Effect.fn('readStoredRun')(function* (
  storePath: string,
  runId: string,
  path?: CallerPath,
) {
  const run = yield* withReadonlyRunStoreFile(storePath, (store) => resolveRun(store, runId, path));

  return run ?? (yield* missingRun(runId, path));
});

export { readStoredRun };
