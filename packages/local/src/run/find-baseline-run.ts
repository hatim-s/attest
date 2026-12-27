import { LATEST_RUN } from '@attest/contracts';
import * as Effect from 'effect/Effect';

import { withReadonlyRunStoreFile } from '../commands/run-store/readonly-run-store.js';
import { findNewestRun } from '../commands/run-store/resolve-run-id.js';
import { recordedEvalRun } from '../commands/show/recorded-eval-run.js';
import { LocalError } from '../errors/index.js';

const sameIds = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && new Set([...left, ...right]).size === left.length;

/**
 * Finds the newest completed eval run of exactly these tests, for `--baseline latest`. A cancelled
 * or failed run stopped partway, so comparing with it would report the missing cases as new.
 */
const findBaselineRun = Effect.fn('findBaselineRun')(function* (
  storePath: string,
  testIds: readonly string[],
) {
  const runId = yield* withReadonlyRunStoreFile(storePath, (store) =>
    findNewestRun(store, ({ id, status }) =>
      status !== 'completed'
        ? Effect.succeed(false)
        : store
            .getRun(id)
            .pipe(
              Effect.map((run) =>
                sameIds(recordedEvalRun(run)?.snapshot.selected_test_ids ?? [], testIds),
              ),
            ),
    ),
  );

  if (runId !== undefined) return runId;

  return yield* new LocalError(
    'resource_not_found',
    `There is no completed run of ${testIds.join(', ')} to compare with.`,
    {
      path: LATEST_RUN,
      hint: 'Run the same tests once without --baseline, or pass the id of another run.',
    },
  );
});

export { findBaselineRun };
