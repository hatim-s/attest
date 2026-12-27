import * as Effect from 'effect/Effect';
import { lstat } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { openEvalProjectStore } from '../commands/eval/eval-project-path.js';
import {
  interruptedEvalRegistrations,
  removeEvalRegistryRecord,
} from '../commands/eval/eval-cancellation.js';
import { LocalError } from '../errors/index.js';
import { errnoCode } from '../internal/errno-code.js';
import { projectStorePath } from '../project/project-store-path.js';
import { recoverStoryTurns } from './recover-story-turns.js';
import { withStoreScope } from '../store/index.js';

type RunHistoryRepair = { repaired: string[]; warnings: string[] };

type RunHistoryNotice = (message: string) => void;

/** Finalizes proven interrupted runs through the writer, retaining existing case records. */
const reconcileInterruptedRuns = Effect.fn('reconcileInterruptedRuns')(function* (
  root: string,
  runId?: string,
  force = false,
) {
  const report: RunHistoryRepair = { repaired: [], warnings: [] };
  const storePath = projectStorePath(root);

  const repair = Effect.gen(function* () {
    const interrupted = yield* interruptedEvalRegistrations(root, runId, force);

    if (interrupted.length === 0) return;

    const file = yield* Effect.tryPromise(() => lstat(storePath)).pipe(
      Effect.catchIf(
        (error) => errnoCode(error.cause) === 'ENOENT',
        () => Effect.succeed(undefined),
      ),
    );

    if (file === undefined) return;

    yield* withStoreScope((owner) =>
      Effect.gen(function* () {
        const store = yield* openEvalProjectStore(root, owner);

        for (const { path, record } of interrupted) {
          yield* Effect.gen(function* () {
            const run = yield* store.runs.getRun(record.run_id).pipe(
              Effect.catchIf(
                (error) => error.code === 'RUN_NOT_FOUND',
                () => Effect.succeed(undefined),
              ),
            );

            if (run?.status === 'running') {
              yield* recoverStoryTurns(root, run, store.runs);

              const saved = yield* store.runs
                .finalizeRun(run.id, 'failed', { code: 'interrupted' })
                .pipe(
                  Effect.catchIf(
                    (error) => error.code === 'RUN_FINALIZED',
                    () => Effect.succeed(undefined),
                  ),
                );

              if (saved?.status === 'failed' && saved.reason?.code === 'interrupted')
                report.repaired.push(saved.id);
            }

            yield* removeEvalRegistryRecord(path, record.token);
          }).pipe(
            Effect.catch(() =>
              Effect.sync(() => {
                report.warnings.push(
                  `Could not repair interrupted run ${record.run_id} at ${storePath}. Retry with attest eval cancel ${record.run_id}.`,
                );
              }),
            ),
          );
        }
      }),
    );
  });

  yield* repair.pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        const help =
          error instanceof LocalError
            ? error.message
            : 'Check access to the run store and retry the command.';

        report.warnings.push(`Could not repair run history at ${storePath}. ${help}`);
      }),
    ),
  );

  return report;
});

const interruptedRunMessage = (id: string): string => `Marked run ${id} failed (interrupted).`;

/** Emits repair notices beside the command's main output, including when the command emits JSON. */
const reportRunHistory = Effect.fn('reportRunHistory')(function* (
  root: string,
  notice: RunHistoryNotice | undefined,
) {
  const { repaired, warnings } = yield* reconcileInterruptedRuns(root);

  for (const id of repaired) notice?.(interruptedRunMessage(id));

  for (const warning of warnings) notice?.(`Warning: ${warning}`);
});

/** Only the canonical store has a cancellation registry for its own run IDs. */
const reportRunStoreHistory = (path: string, notice: RunHistoryNotice | undefined) => {
  const directory = dirname(path);

  return basename(directory) === '.attest' && basename(path) === 'runs.db'
    ? reportRunHistory(dirname(directory), notice)
    : Effect.void;
};

export {
  interruptedRunMessage,
  reconcileInterruptedRuns,
  reportRunHistory,
  reportRunStoreHistory,
  type RunHistoryNotice,
};
