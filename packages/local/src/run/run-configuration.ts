import { controlRunProcessGroups } from '@attest/executor/invoke';
import * as Deferred from 'effect/Deferred';
import { PROJECT_STORE_PATH } from '../project/project-store-path.js';
import { CancellationRegistry } from '../commands/eval/eval-cancellation-registry.js';
import { finishWithRelease } from '../internal/lifecycle-cause.js';
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';

import {
  parseWithSchemaSync,
  EVAL_RUN_SCHEMA_ID,
  evalRunSchema,
  type EvalEvent,
  type EvalRunRequest,
} from '@attest/contracts';
import type { StoreError } from '@attest/core';
import { executeResolvedEvalPlan, type EvalTerminalFailureFactory } from '@attest/runtime';

import * as Exit from 'effect/Exit';
import { EvalApplication } from '../commands/eval/eval-application.js';
import { applicationStore } from '../commands/eval/eval-application-store.js';
import { LocalError } from '../errors/index.js';
import type { AnchoredCleanupFailure, AnchoredFileFailure } from '../internal/open-anchored.js';
import { createRunIdentity } from '../store/run-store.js';
import { createEvalCaseRunner } from '../commands/eval/eval-agent-runner.js';
import {
  detachEvalRun,
  registerEvalRun,
  unregisterEvalRun,
} from '../commands/eval/eval-cancellation.js';
import { prepareOutputFile, preflightOutputFile } from '../internal/output-path.js';
import { prepareProjectFile } from '../project/project-path.js';
import { EvalEventQueue } from '../commands/eval/eval-event-source.js';
import {
  createEvalArtifactWriter,
  createEvalBaselineAdapter,
  createEvalPersistenceAdapter,
} from '../commands/eval/eval-persistence.js';
import { resolveEvalRun } from '../commands/eval/eval-resolver.js';
import { metricSandboxIsolation } from '../commands/eval/metric-sandbox.js';
import { loadCommandProject } from '../commands/project/load-command-project.js';
import { readGitMetadata } from './git-metadata.js';
import { reportRunHistory, type RunHistoryNotice } from './reconcile-interrupted-runs.js';
import { readStoredRun } from './read-stored-run.js';

type RunConfigurationOptions = {
  onRepair?: RunHistoryNotice;
  onProgress?: (event: EvalEvent) => Effect.Effect<void>;
  allowExternalJUnit?: boolean;
  argv: readonly string[];
  project?: string;
  signal: AbortSignal;
  terminalFailure: EvalTerminalFailureFactory;
  workingDirectory: string;
};

/** Runs one immutable snapshot through resolver, engine, adapters, store, artifacts, and events. */
const runConfiguration = Effect.fn('runConfiguration')(function* (
  request: EvalRunRequest,
  options: RunConfigurationOptions,
): Effect.fn.Return<
  AsyncIterable<EvalEvent>,
  LocalError | StoreError | AnchoredFileFailure | AnchoredCleanupFailure,
  EvalApplication | CancellationRegistry
> {
  const project = yield* loadCommandProject({
    project: options.project,
    workingDirectory: options.workingDirectory,
  });

  // Git only needs the project root, so it runs beside resolution. It must be joined before the
  // run writes into the project, or those files would mark the work tree dirty.
  const [git, resolved] = yield* Effect.all(
    [readGitMetadata(project.root), resolveEvalRun(project, request, { argv: options.argv })],
    { concurrency: 2 },
  );

  const identity = createRunIdentity();

  let runCandidate: typeof evalRunSchema.Encoded = {
    schema: EVAL_RUN_SCHEMA_ID,
    run_id: identity.id,
    created_at: identity.createdAt,
    snapshot_hash: resolved.snapshotHash,
    snapshot: resolved.snapshot,
    effective_command: resolved.effectiveCommand,
  };

  if (git !== undefined) runCandidate = { ...runCandidate, git: git };
  const run = parseWithSchemaSync(evalRunSchema, runCandidate);

  const storePath = yield* prepareProjectFile(project.root, PROJECT_STORE_PATH, {
    errorCode: 'run_failed',
    message: 'The eval run store is not a safe project file.',
  });

  yield* reportRunHistory(project.root, options.onRepair);

  // Confirm the baseline exists before any candidate side effect.
  const baselineRunId = resolved.effectiveCommand.resolved.baseline_run_id;

  if (baselineRunId !== undefined) yield* readStoredRun(storePath, baselineRunId);

  const junitPath = resolved.effectiveCommand.resolved.junit_path;
  const allowExternalJUnit = options.allowExternalJUnit === true;

  const destination =
    junitPath === undefined
      ? undefined
      : yield* prepareOutputFile(project.root, junitPath, allowExternalJUnit);

  if (junitPath !== undefined && destination !== undefined)
    yield* preflightOutputFile(junitPath, destination);

  const application = yield* EvalApplication;
  const store = yield* applicationStore(project.root);
  // Only registration precedes readiness, so its failure is the only one the caller awaits.
  const ready = yield* Deferred.make<void, LocalError>();
  const queue = new EvalEventQueue();

  const plan = {
    run,
    cases: resolved.cases.map((payload) => ({
      configured_index: payload.configured_index,
      test_id: payload.test_id,
      case_id: payload.case_id,
      source: payload.source,
      test_concurrency: payload.concurrency,
      payload,
    })),
  };

  const metricSandbox = run.effective_command.resolved.execution?.metric_sandbox;
  const controller = new AbortController();

  const task = Effect.scoped(
    Effect.gen(function* () {
      yield* Effect.acquireRelease(controlRunProcessGroups(run.run_id, 'acquire'), () =>
        controlRunProcessGroups(run.run_id, 'release'),
      );

      const registry = yield* registerEvalRun(project.root, run.run_id).pipe(
        Effect.onError((cause) => Deferred.failCause(ready, cause)),
      );

      yield* Deferred.succeed(ready, undefined);

      const primary = yield* Effect.exit(
        Effect.gen(function* () {
          const runner = yield* createEvalCaseRunner(project.root, store.cache, run, {
            cases: resolved.cases,
          });

          return yield* executeResolvedEvalPlan(
            plan,
            runner,
            createEvalPersistenceAdapter(store, {
              cases: resolved.cases,
              storePath,
              projectRoot: project.root,
            }),
            {
              artifacts:
                destination === undefined ? undefined : createEvalArtifactWriter(destination),
              baseline: createEvalBaselineAdapter(store),
              isolation:
                metricSandbox === undefined
                  ? undefined
                  : metricSandboxIsolation(project.root, resolved.cases, {
                      image: metricSandbox.image,
                    }),
              onEvent: (event) =>
                queue.offer(event).pipe(Effect.andThen(options.onProgress?.(event) ?? Effect.void)),
              signal: AbortSignal.any([options.signal, registry.signal, controller.signal]),
              terminalFailure: options.terminalFailure,
            },
          );
        }),
      );

      const release = yield* Effect.exit(
        Exit.isSuccess(primary) && primary.value.can_release_cancellation_ownership
          ? unregisterEvalRun(registry)
          : detachEvalRun(registry),
      );

      return yield* finishWithRelease(primary, [release]);
    }),
  ).pipe(Effect.asVoid);

  // Scope closure waits for this evidence owner; business cancellation is supplied by signal.
  const fiber = yield* Effect.forkIn(
    Effect.uninterruptible(
      Effect.gen(function* () {
        const exit = yield* Effect.exit(task);

        if (Exit.isFailure(exit)) queue.fail(Cause.squash(exit.cause));

        queue.close();

        return yield* exit;
      }),
    ),
    application.scope,
  );

  application.runs.push({ fiber, controller });
  yield* Deferred.await(ready);

  return queue;
});

export { runConfiguration, type RunConfigurationOptions };
