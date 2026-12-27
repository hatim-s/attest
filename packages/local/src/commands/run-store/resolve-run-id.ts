import * as Effect from 'effect/Effect';
import { LATEST_RUN } from '@attest/contracts';
import type { RunPage, RunStore, StoreError } from '@attest/core';

import { LocalError } from '../../errors/index.js';
import { missingResource } from '../shared/resource-lookup.js';

const noFinishedRun = (): LocalError =>
  new LocalError('resource_not_found', 'This project has no finished runs.', {
    path: LATEST_RUN,
    hint: 'Run `attest eval run --all` first, or pass the id of a run that is still running.',
  });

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

/** Unfinished runs include any that a killed process left behind. */
const newestFinishedRun = Effect.fn('newestFinishedRun')(function* (store: RunStore) {
  const id = yield* findNewestRun(store, ({ status }) => Effect.succeed(status !== 'running'));

  return id ?? (yield* noFinishedRun());
});

/** Turns `latest` into the id of the newest finished run and passes any other id through. */
const resolveRunId = (store: RunStore, runId: string) =>
  runId === LATEST_RUN ? newestFinishedRun(store) : Effect.succeed(runId);

/** Reports a run the store does not hold; a missing store has no latest run either. */
const missingRun = (runId: string): LocalError =>
  runId === LATEST_RUN ? noFinishedRun() : missingResource('run', runId);

export { findNewestRun, missingRun, resolveRunId };
