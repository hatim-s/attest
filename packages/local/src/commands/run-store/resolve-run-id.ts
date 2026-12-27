import * as Effect from 'effect/Effect';
import type { RunStore } from '@attest/core';

import { LocalError } from '../../errors/index.js';
import { missingResource } from '../shared/resource-lookup.js';

/** The word a command accepts in place of a run id. */
const LATEST_RUN = 'latest';

const noFinishedRun = (): LocalError =>
  new LocalError('resource_not_found', 'This project has no finished runs.', {
    path: LATEST_RUN,
    hint: 'Run `attest eval run --all` first, or pass the id of a run that is still running.',
  });

/** Pages newest first past unfinished runs, which include any that a killed process left behind. */
const newestFinishedRun = Effect.fn('newestFinishedRun')(function* (store: RunStore) {
  let cursor: string | undefined;

  do {
    const page = yield* store.listRuns({ cursor });
    const run = page.items.find((item) => item.status !== 'running');

    if (run !== undefined) return run.id;
    cursor = page.nextCursor;
  } while (cursor !== undefined);

  return yield* noFinishedRun();
});

/** Turns `latest` into the id of the newest finished run and passes any other id through. */
const resolveRunId = (store: RunStore, runId: string) =>
  runId === LATEST_RUN ? newestFinishedRun(store) : Effect.succeed(runId);

/** Reports a run the store does not hold; a missing store has no latest run either. */
const missingRun = (runId: string): LocalError =>
  runId === LATEST_RUN ? noFinishedRun() : missingResource('run', runId);

export { LATEST_RUN, missingRun, resolveRunId };
