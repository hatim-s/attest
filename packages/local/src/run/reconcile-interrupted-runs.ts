import * as Effect from 'effect/Effect';
import { openEvalProjectStore } from '../commands/eval/eval-project-path.js';
import {
  interruptedEvalRegistrations,
  removeEvalRegistryRecord,
} from '../commands/eval/eval-cancellation.js';
import { withReadonlyRunStore } from '../commands/run-store/readonly-run-store.js';
import { withStoreScope } from '../store/index.js';

/** Repairs only runs with a dead registered owner, preserving the cases already in SQLite. */
const reconcileInterruptedRuns = Effect.fn('reconcileInterruptedRuns')(function* (
  root: string,
  runId?: string,
  force = false,
) {
  const interrupted = yield* interruptedEvalRegistrations(root, runId, force);

  if (interrupted.length === 0) return [];

  // Open a writer only when there is a running record to repair in the existing store.
  const status = yield* withReadonlyRunStore(root, (store) =>
    Effect.forEach(interrupted, ({ record }) =>
      store.getRun(record.run_id).pipe(
        Effect.catchIf(
          (error) => error.code === 'RUN_NOT_FOUND',
          () => Effect.succeed(undefined),
        ),
      ),
    ),
  );

  const running = status?.filter((run) => run?.status === 'running') ?? [];

  const repaired =
    running.length === 0
      ? []
      : yield* withStoreScope((owner) =>
          Effect.gen(function* () {
            const store = yield* openEvalProjectStore(root, owner);

            return yield* Effect.forEach(running, (run) =>
              store.runs.finalizeRun(run.id, 'failed', 'interrupted').pipe(
                Effect.catchIf(
                  (error) => error.code === 'RUN_FINALIZED' || error.code === 'RUN_NOT_FOUND',
                  () => Effect.succeed(undefined),
                ),
              ),
            );
          }),
        );

  yield* Effect.forEach(interrupted, ({ path, record }) =>
    removeEvalRegistryRecord(path, record.token).pipe(Effect.orElseSucceed(() => undefined)),
  );

  return repaired.flatMap((run) =>
    run?.status === 'failed' && run.reason === 'interrupted' ? [run.id] : [],
  );
});

export { reconcileInterruptedRuns };
