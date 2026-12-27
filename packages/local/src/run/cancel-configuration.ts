import * as Console from 'effect/Console';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import { LATEST_RUN, type EvalCancelRequest, type EvalCancelResult } from '@attest/contracts';
import type { RunStatus } from '@attest/core';
import { signalRegisteredEvalRun } from '../commands/eval/eval-cancellation.js';
import { withReadonlyRunStoreFile } from '../commands/run-store/readonly-run-store.js';
import { findNewestRun } from '../commands/run-store/resolve-run.js';
import { loadCommandProject } from '../commands/project/load-command-project.js';
import { LocalError } from '../errors/index.js';
import { projectStorePath } from '../project/project-store-path.js';
import { interruptedRunMessage, reconcileInterruptedRuns } from './reconcile-interrupted-runs.js';
import { readStoredRun } from './read-stored-run.js';

type CancelConfigurationOptions = {
  project?: string;
  workingDirectory: string;
};

type CancelConfigurationResult = {
  projectHash: string;
  runId: string;
  status: Extract<EvalCancelResult, { ok: true }>['result']['status'];
};

/** Finds the newest run whose stored status still needs an ownership check. */
const newestRunningRun = (storePath: string) =>
  withReadonlyRunStoreFile(storePath, (store) =>
    findNewestRun(store, ({ status }) => Effect.succeed(status === 'running')),
  );

const terminalStatus = (status: RunStatus): 'already_cancelled' | 'already_terminal' =>
  status === 'cancelled' ? 'already_cancelled' : 'already_terminal';

/** Requests cancellation for one run and repairs it if the registry proves its owner is gone. */
const cancelRun = Effect.fn('cancelRun')(function* (
  root: string,
  storePath: string,
  runId: string,
  force?: boolean,
) {
  const requested = yield* signalRegisteredEvalRun(root, runId, force);

  if (requested === 'cancellation_requested') return requested;

  if (requested === 'owner_gone') {
    const { repaired, warnings } = yield* reconcileInterruptedRuns(root, runId, force);

    if (repaired.length > 0) return 'interrupted' as const;

    if (warnings.length > 0)
      return yield* new LocalError('run_failed', warnings.join(' '), { path: '/run_id' });
  }

  const run = yield* readStoredRun(storePath, runId);

  if (run.status === 'running') {
    return yield* Effect.fail(
      new LocalError('run_failed', `Could not confirm the owner of run ${runId}.`, {
        path: '/run_id',
        hint: `Run \`attest show run ${runId}\` to check its status and inspect .attest/eval-runs for its owner.`,
      }),
    );
  }

  return terminalStatus(run.status);
});

/**
 * Cancels the newest run that is still going. Runs whose owner died are marked failed and passed over.
 * With `force` nothing is passed over, because the caller vouched for the owner of one run only.
 */
const cancelLatest = Effect.fn('cancelLatest')(function* (
  root: string,
  storePath: string,
  force?: boolean,
) {
  const repaired = new Set<string>();

  return yield* Effect.gen(function* () {
    let runId = yield* newestRunningRun(storePath);

    while (runId !== undefined) {
      const status = yield* cancelRun(root, storePath, runId, force);

      // A run that ended by itself in the meantime is still the one the caller meant.
      if (status !== 'interrupted' || force) return { runId, status };

      repaired.add(runId);
      runId = yield* newestRunningRun(storePath);
    }

    const run = yield* readStoredRun(storePath, LATEST_RUN);
    const status = repaired.has(run.id) ? ('interrupted' as const) : terminalStatus(run.status);

    return { runId: run.id, status };
  }).pipe(
    Effect.onExit((exit) =>
      Effect.forEach(
        repaired,
        (runId) =>
          Exit.isSuccess(exit) && exit.value.status === 'interrupted' && exit.value.runId === runId
            ? Effect.void
            : Console.error(interruptedRunMessage(runId)),
        { discard: true },
      ),
    ),
  );
});

/** Resolves the project and cancels either one explicit run or the newest live run. */
const cancelConfiguration = Effect.fn('cancelConfiguration')(function* (
  request: EvalCancelRequest,
  options: CancelConfigurationOptions,
) {
  const project = yield* loadCommandProject({
    project: options.project,
    workingDirectory: options.workingDirectory,
  });

  const storePath = projectStorePath(project.root);
  const { run_id: runId, force } = request;

  const result =
    runId === LATEST_RUN
      ? yield* cancelLatest(project.root, storePath, force)
      : { runId, status: yield* cancelRun(project.root, storePath, runId, force) };

  return { ...result, projectHash: project.projectHash } satisfies CancelConfigurationResult;
});

export { cancelConfiguration, type CancelConfigurationOptions };
