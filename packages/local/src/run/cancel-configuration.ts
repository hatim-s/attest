import * as Effect from 'effect/Effect';
import type { EvalCancelRequest, EvalCancelResult } from '@attest/contracts';
import type { StoreError } from '@attest/core';
import type { CancellationRegistry } from '../commands/eval/eval-cancellation-registry.js';
import { signalRegisteredEvalRun } from '../commands/eval/eval-cancellation.js';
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

  const result = { projectHash: project.projectHash, runId: request.run_id };
  const requested = yield* signalRegisteredEvalRun(project.root, request.run_id, request.force);

  if (requested === 'cancellation_requested') return { ...result, status: requested };

  if (requested === 'owner_gone') {
    const { repaired, warnings } = yield* reconcileInterruptedRuns(
      project.root,
      request.run_id,
      request.force,
    );

    if (repaired.length > 0) return { ...result, status: 'interrupted' };

    if (warnings.length > 0)
      return yield* new LocalError('run_failed', warnings.join(' '), { path: request.run_id });
  }

  const run = yield* readStoredRun(projectStorePath(project.root), request.run_id);

  if (run.status === 'running') {
    return yield* Effect.fail(
      new LocalError('run_failed', `Could not confirm the owner of run ${request.run_id}.`, {
        path: request.run_id,
        hint: `Run attest show run ${request.run_id} to check its status and inspect .attest/eval-runs for its owner.`,
      }),
    );
  }

  return {
    ...result,
    status: run.status === 'cancelled' ? 'already_cancelled' : 'already_terminal',
  };
});

export { cancelConfiguration, type CancelConfigurationOptions };
