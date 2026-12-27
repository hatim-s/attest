import * as Effect from 'effect/Effect';
import { LATEST_RUN } from '@tasdiq/contracts';
import { StoreError, type RunPage, type RunStore } from '@tasdiq/core';

import { LocalError, type CallerPath } from '../../errors/index.js';
import { missingResource } from '../shared/resource-lookup.js';

/**
 * Reports a run that is not there, the same way for every command: an id the store does not hold,
 * or `latest` in a project with no finished run. A project without a store has neither.
 */
const missingRun = (runId: string, path: CallerPath = '/run_id'): LocalError =>
  runId === LATEST_RUN
    ? new LocalError('resource_not_found', 'This project has no finished runs.', {
        path,
        hint: 'Run `tasdiq eval run --all` first. `tasdiq list runs` also shows runs that are still going.',
      })
    : missingResource('run', runId, { path });

/** Pages newest first to the first run that matches. */
const findNewestRun = Effect.fn('findNewestRun')(function* (
  store: RunStore,
  matches: (run: RunPage['items'][number]) => Effect.Effect<boolean, StoreError>,
) {
  let cursor: string | undefined;

  do {
    const page = yield* store.listRuns({ cursor });

    for (const run of page.items) if (yield* matches(run)) return run.id;

    cursor = page.nextCursor;
  } while (cursor !== undefined);

  return undefined;
});

/**
 * Reads the run that a command names by its full id or by `latest`, the newest finished run.
 * Unfinished runs include any that a killed process left behind, so `latest` skips them.
 */
const resolveRun = Effect.fn('resolveRun')(function* (
  store: RunStore,
  runId: string,
  path?: CallerPath,
) {
  const id =
    runId === LATEST_RUN
      ? yield* findNewestRun(store, ({ status }) => Effect.succeed(status !== 'running'))
      : runId;

  if (id === undefined) return yield* missingRun(runId, path);

  return yield* store
    .getRun(id)
    .pipe(
      Effect.mapError((error) =>
        error instanceof StoreError && error.code === 'RUN_NOT_FOUND'
          ? missingRun(runId, path)
          : error,
      ),
    );
});

export { findNewestRun, missingRun, resolveRun };
