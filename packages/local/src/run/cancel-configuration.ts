import * as Effect from 'effect/Effect';
import { LATEST_RUN, type EvalCancelRequest, type EvalCancelResult } from '@attest/contracts';
import type { StoreError } from '@attest/core';
import type { CancellationRegistry } from '../commands/eval/eval-cancellation-registry.js';
import { signalRegisteredEvalRun } from '../commands/eval/eval-cancellation.js';
import { withReadonlyRunStoreFile } from '../commands/run-store/readonly-run-store.js';
import { findNewestRun } from '../commands/run-store/resolve-run.js';
import { loadCommandProject } from '../commands/project/load-command-project.js';
import { LocalError } from '../errors/index.js';
import type { AnchoredCleanupFailure, AnchoredFileFailure } from '../internal/open-anchored.js';
import { projectStorePath } from '../project/project-store-path.js';
import { reconcileInterruptedRuns } from './reconcile-interrupted-runs.js';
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

/** Reads `latest` as the newest run that is still going, because only that one can be cancelled. */
const newestRunningRun = (storePath: string) =>
  withReadonlyRunStoreFile(storePath, (store) =>
    findNewestRun(store, ({ status }) => Effect.succeed(status === 'running')),
  );

/** Requests cancellation through the active registry, then reports persisted terminal state. */
const cancelConfiguration = Effect.fn('cancelConfiguration')(function* (
  request: EvalCancelRequest,
  options: CancelConfigurationOptions,
): Effect.fn.Return<
  CancelConfigurationResult,
  LocalError | StoreError | AnchoredFileFailure | AnchoredCleanupFailure,
  CancellationRegistry
> {
  const project = yield* loadCommandProject({
    project: options.project,
    workingDirectory: options.workingDirectory,
  });

  const storePath = projectStorePath(project.root);

  const runId =
    request.run_id === LATEST_RUN
      ? ((yield* newestRunningRun(storePath)) ?? (yield* readStoredRun(storePath, LATEST_RUN)).id)
      : request.run_id;

  const result = { projectHash: project.projectHash, runId };
  const requested = yield* signalRegisteredEvalRun(project.root, runId, request.force);

  if (requested === 'cancellation_requested') return { ...result, status: requested };

  if (requested === 'owner_gone') {
    const { repaired, warnings } = yield* reconcileInterruptedRuns(
      project.root,
      runId,
      request.force,
    );

    if (repaired.length > 0) return { ...result, status: 'interrupted' };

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

  return {
    ...result,
    status: run.status === 'cancelled' ? 'already_cancelled' : 'already_terminal',
  };
});

export { cancelConfiguration, type CancelConfigurationOptions };
