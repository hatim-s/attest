import * as Effect from 'effect/Effect';
import { LATEST_RUN, type EvalCancelRequest } from '@attest/contracts';
import type { StoreError } from '@attest/core';
import type { CancellationRegistry } from '../commands/eval/eval-cancellation-registry.js';
import { signalRegisteredEvalRun } from '../commands/eval/eval-cancellation.js';
import { withReadonlyRunStoreFile } from '../commands/run-store/readonly-run-store.js';
import { findNewestRun, missingRun, resolveRunId } from '../commands/run-store/resolve-run-id.js';
import { loadCommandProject } from '../commands/project/load-command-project.js';
import { LocalError } from '../errors/index.js';
import type { AnchoredCleanupFailure, AnchoredFileFailure } from '../internal/open-anchored.js';
import type { ProcessPresenceFailure } from '../internal/process-presence.js';
import { projectStorePath } from '../project/project-store-path.js';
import { readStoredRun } from './read-stored-run.js';

type CancelConfigurationOptions = {
  project?: string;
  workingDirectory: string;
};

type CancelConfigurationResult = {
  projectHash: string;
  runId: string;
  status: 'cancellation_requested' | 'already_cancelled' | 'already_terminal';
};

/** Picks the newest run that is still going, else the newest finished one. */
const newestRun = Effect.fn('newestRun')(function* (storePath: string) {
  const id = yield* withReadonlyRunStoreFile(storePath, (store) =>
    findNewestRun(store, ({ status }) => Effect.succeed(status === 'running')).pipe(
      Effect.flatMap((running) =>
        running === undefined ? resolveRunId(store, LATEST_RUN) : Effect.succeed(running),
      ),
    ),
  );

  return id ?? (yield* missingRun(LATEST_RUN));
});

/** Requests cancellation through the active registry, then reports persisted terminal state. */
const cancelConfiguration = Effect.fn('cancelConfiguration')(function* (
  request: EvalCancelRequest,
  options: CancelConfigurationOptions,
): Effect.fn.Return<
  CancelConfigurationResult,
  LocalError | StoreError | AnchoredFileFailure | AnchoredCleanupFailure | ProcessPresenceFailure,
  CancellationRegistry
> {
  const project = yield* loadCommandProject({
    project: options.project,
    workingDirectory: options.workingDirectory,
  });

  const storePath = projectStorePath(project.root);
  const runId = request.run_id === LATEST_RUN ? yield* newestRun(storePath) : request.run_id;
  const result = { projectHash: project.projectHash, runId };
  const requested = yield* signalRegisteredEvalRun(project.root, runId);

  if (requested === 'cancellation_requested') return { ...result, status: requested };
  const run = yield* readStoredRun(storePath, runId);

  return {
    ...result,
    status: run.status === 'cancelled' ? 'already_cancelled' : 'already_terminal',
  };
});

export { cancelConfiguration, type CancelConfigurationOptions };
