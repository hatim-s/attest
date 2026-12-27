import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import { withCancellationOwner } from '@attest/executor/lifecycle';
import { observe, ordinaryError, withEvidence } from '../lifecycle.js';
import type { EvalEvent } from '@attest/contracts';
import { toBaselineComparison, type RunDiff } from '@attest/core';

import { EvalEngineError, isCleanupUncertain } from '../errors.js';
import { withEvalHooks } from '../hooks.js';
import { evaluatePassGates } from '../pass-gates.js';
import { createEvalJUnitPayload } from '../junit.js';
import { failingCasesOf, summarizeEvalCases, toSelectionResult } from '../normalization.js';
import type {
  EvalCaseRecord,
  EvalCaseRunner,
  EvalExecutionResult,
  EvalJUnitPayload,
  EvalPersistenceAdapter,
  EvalRunStatus,
  ExecuteEvalOptions,
  ResolvedEvalPlan,
} from '../types.js';
import { createEventCollector, MAXIMUM_EVENTS } from './event-collector.js';
import { executeCases } from './execute-cases.js';
import { expectedEventCount, validateResolvedPlan } from './plan-validation.js';
import {
  createRunFailureRecorder,
  describeRunFailure,
  storedReasonFor,
  type RunFailure,
} from './run-failures.js';
import {
  defaultTerminalFailure,
  preOrchestrationFailure,
  terminalResultFor,
  compactTerminalResult,
  type RunResultFacts,
} from './run-results.js';

/** Reads abort state through a call so earlier narrowing of `signal.aborted` does not stick. */
const isAborted = (signal: AbortSignal | undefined): boolean => signal?.aborted === true;

/** Facts gathered while a run executes that decide its terminal status. */
type RunStatusInputs = {
  callerCancelled: boolean;
  timedOut: boolean;
  hasCancelledCase: boolean;
  hasCaseError: boolean;
  casePersistenceConfirmed: boolean;
  failures: readonly RunFailure[];
};

/**
 * Lost case records fail a run. Cancellation takes precedence over ordinary phase errors,
 * and unconfirmed cleanup is carried in the run's diagnostics.
 */
const classifyRunStatus = (inputs: RunStatusInputs): EvalRunStatus => {
  if (!inputs.casePersistenceConfirmed) return 'failed';

  if (inputs.callerCancelled || (!inputs.timedOut && inputs.hasCancelledCase)) return 'cancelled';

  if (
    inputs.timedOut ||
    inputs.hasCaseError ||
    inputs.failures.some(({ code }) => code === 'run_failed' || code === 'output_write_failed')
  ) {
    return 'failed';
  }

  return 'completed';
};

/** Requests business abort on interruption and joins the evidence owner before returning its Cause. */
const executeResolvedEvalPlan = <Payload>(
  plan: ResolvedEvalPlan<Payload>,
  runner: EvalCaseRunner<Payload>,
  persistence: EvalPersistenceAdapter<Payload>,
  options: ExecuteEvalOptions<Payload> = {},
): Effect.Effect<EvalExecutionResult<Payload>, Error> =>
  withCancellationOwner(
    (ownerSignal) => {
      const signal = options.signal ? AbortSignal.any([options.signal, ownerSignal]) : ownerSignal;

      return executeOwned(plan, runner, persistence, { ...options, signal });
    },
    () => new EvalEngineError({ reason: 'owner_interrupted' }),
    (cause, completed) =>
      withEvidence(Exit.isFailure(completed) ? completed.cause : cause, [cause], completed),
  );

/** Runs callbacks once and records their full Causes until all persistence and release work settles. */
const executeOwned = <Payload>(
  plan: ResolvedEvalPlan<Payload>,
  caseRunner: EvalCaseRunner<Payload>,
  persistence: EvalPersistenceAdapter<Payload>,
  options: ExecuteEvalOptions<Payload>,
) =>
  Effect.gen(function* () {
    const run = plan.run;
    const runner = withEvalHooks(run, caseRunner, options.hooks ?? [], options.isolation);
    const now = options.now ?? (() => new Date().toISOString());
    const terminalFailure = options.terminalFailure ?? defaultTerminalFailure;

    const early = (status: 'failed' | 'cancelled', message: string) =>
      preOrchestrationFailure<Payload>(run, {
        time: now(),
        status,
        finalResult: terminalFailure(status === 'cancelled' ? 'cancelled' : 'run_failed', message),
        onEvent: options.onEvent,
      });

    const planError =
      validateResolvedPlan(plan, run) ??
      (expectedEventCount(plan) > MAXIMUM_EVENTS
        ? 'Resolved eval plan exceeds the configured event count cap.'
        : undefined);

    if (planError) return yield* early('failed', planError);

    if (isAborted(options.signal))
      return yield* early('cancelled', 'Eval run was cancelled before orchestration started.');
    const created = yield* observe(() => persistence.createRun(run));

    if (Exit.isFailure(created)) {
      if (!ordinaryError(created.cause)) return yield* Effect.failCause(created.cause);

      return yield* early('failed', describeRunFailure('create', created.cause).message);
    }

    const recorder = createRunFailureRecorder();
    const { failures, record, attempt } = recorder;

    const collector = createEventCollector(now, options.onEvent, (cause) =>
      record('delivery', cause),
    );

    const gatherCauses = () =>
      failures.flatMap(({ cause }) => (cause === undefined ? [] : [cause]));

    const timeoutMs = run.effective_command.resolved.timeout_ms;

    let data: Extract<EvalEvent, { event: 'run_started' }>['data'] = {
      run_id: run.run_id,
      snapshot_hash: run.snapshot_hash,
      total_cases: plan.cases.length,
      concurrency: run.effective_command.resolved.concurrency,
    };

    if (timeoutMs !== undefined) data = { ...data, timeout_ms: timeoutMs };

    if (run.snapshot.selection)
      data = { ...data, selection: toSelectionResult(run.snapshot.selection) };

    const started = yield* attempt('start', () => collector.emit({ event: 'run_started', data }));

    if (Exit.isFailure(started)) {
      const failed = yield* early('failed', describeRunFailure('start', started.cause).message);

      const finalized = yield* observe(() =>
        persistence.finalizeRun(run.run_id, 'failed', failed.summary),
      );

      failed.can_release_cancellation_ownership = Exit.isSuccess(finalized);

      const all = [...gatherCauses(), ...(Exit.isFailure(finalized) ? [finalized.cause] : [])];

      const fatal = all.find((c) => ordinaryError(c) === undefined);

      if (fatal) return yield* Effect.failCause(withEvidence(all[0] ?? fatal, all, failed));

      return failed;
    }

    const deadline = new AbortController();

    const signal = options.signal
      ? AbortSignal.any([options.signal, deadline.signal])
      : deadline.signal;

    let records: EvalCaseRecord<Payload>[] = [];
    let durableRecords: EvalCaseRecord<Payload>[] = [];
    let casePersistenceConfirmed = true;

    const runCasesPhase = () =>
      attempt('orchestration', () =>
        Effect.scoped(
          Effect.gen(function* () {
            // Stop the deadline before cleanup, even when admission or scheduling fails.
            if (timeoutMs !== undefined) {
              yield* Effect.forkScoped(
                Effect.sleep(timeoutMs).pipe(
                  Effect.andThen(
                    Effect.sync(() =>
                      deadline.abort(new EvalEngineError({ reason: 'deadline_exceeded' })),
                    ),
                  ),
                ),
                { startImmediately: true, uninterruptible: false },
              );
            }

            const before = yield* attempt(
              'before_run',
              () => runner.beforeRun?.(run.run_id, signal) ?? Effect.void,
            );

            if (Exit.isFailure(before)) return;

            const state = yield* executeCases(
              run,
              plan.cases,
              runner,
              persistence,
              signal,
              collector.emit,
              recorder,
            );

            records = state.records;
            durableRecords = state.durableRecords;
            casePersistenceConfirmed = state.persistenceConfirmed;
          }),
        ),
      );

    const cleanupPhase = () =>
      attempt('cleanup', () => runner.cleanup?.(run.run_id) ?? Effect.void);

    yield* runCasesPhase();
    const timedOut = deadline.signal.aborted;
    const cleanup = yield* cleanupPhase();
    let cleanupConfirmed = Exit.isSuccess(cleanup);
    const normalized = durableRecords.map((r) => r.normalized);
    const summary = summarizeEvalCases(normalized);

    const statusInputs = (): RunStatusInputs => ({
      callerCancelled: isAborted(options.signal),
      timedOut,
      hasCancelledCase: normalized.some((c) => c.outcome === 'cancelled'),
      hasCaseError: normalized.some((c) => c.verdict === 'error'),
      casePersistenceConfirmed,
      failures,
    });

    const grade = (status: EvalRunStatus) =>
      evaluatePassGates({
        cases: normalized,
        selected: run.snapshot.selected_cases,
        gates: run.effective_command.resolved.pass_gates,
        completed: status === 'completed',
      });

    let baselineDiff: RunDiff | undefined;
    let junit: EvalJUnitPayload | undefined;

    const { baseline_run_id: baselineRunId, junit_path: junitPath } =
      run.effective_command.resolved;

    // The diff reads the stored run, so it needs every case on disk. A cancelled run ends without it.
    const compareBaselinePhase = () =>
      Effect.gen(function* () {
        if (
          baselineRunId !== undefined &&
          casePersistenceConfirmed &&
          normalized.length > 0 &&
          classifyRunStatus(statusInputs()) !== 'cancelled'
        ) {
          const baseline = options.baseline;

          if (!baseline) record('baseline_missing');
          else {
            const diff = yield* attempt('baseline', () =>
              baseline.diffRuns({ baselineRunId, candidateRunId: run.run_id }),
            );

            if (Exit.isSuccess(diff)) baselineDiff = diff.value;
          }
        }
      });

    const writeJUnitPhase = (status: EvalRunStatus) =>
      Effect.gen(function* () {
        if (
          junitPath === undefined ||
          (normalized.length === 0 && !run.effective_command.resolved.pass_gates?.length)
        )
          return;
        const artifacts = options.artifacts;

        if (!artifacts) {
          record('junit_missing');

          return;
        }

        const published = yield* attempt('junit', () =>
          Effect.gen(function* () {
            const payload = createEvalJUnitPayload(run.run_id, normalized, grade(status).passGates);
            yield* artifacts.writeJUnitAtomically(junitPath, payload);

            return payload;
          }),
        );

        if (Exit.isSuccess(published)) junit = published.value;
      });

    const afterRunPhase = () =>
      Effect.gen(function* () {
        const proposedStatus = classifyRunStatus(statusInputs());

        const after = yield* attempt(
          'after_run',
          () => runner.afterRun?.(run.run_id, proposedStatus, summary) ?? Effect.void,
        );

        if (Exit.isFailure(after) && isCleanupUncertain(ordinaryError(after.cause)))
          cleanupConfirmed = false;
      });

    yield* compareBaselinePhase();
    const artifactStatus = classifyRunStatus(statusInputs());
    yield* writeJUnitPhase(artifactStatus);

    yield* afterRunPhase();

    let status = classifyRunStatus(statusInputs());

    // Commit the terminal row once the last hook has reported its outcome.
    const finalize = () => {
      const reason = storedReasonFor(failures);

      return reason === undefined
        ? persistence.finalizeRun(run.run_id, status, summary)
        : persistence.finalizeRun(run.run_id, status, summary, reason);
    };

    let finalizationConfirmed = true;

    const reconcile = () =>
      Effect.gen(function* () {
        status = 'failed';

        const exit = yield* attempt('reconcile', finalize);

        if (Exit.isFailure(exit)) finalizationConfirmed = false;
      });

    const finalizePhase = () =>
      Effect.gen(function* () {
        const finalized = yield* attempt('finalize', finalize);

        if (Exit.isFailure(finalized)) {
          finalizationConfirmed = false;
          yield* reconcile();
        }
      });

    yield* finalizePhase();

    // Run hooks and finalization may fail after the first JUnit write. Refresh its gates
    // with the terminal status while retaining the same case evidence.
    if (
      junit !== undefined &&
      status !== artifactStatus &&
      run.effective_command.resolved.pass_gates?.length
    )
      yield* writeJUnitPhase(status);

    const facts: RunResultFacts = {
      run,
      summary,
      cases: normalized,
      failingCases: failingCasesOf(normalized),
      junitPath: junit === undefined ? undefined : junitPath,
      grading: grade(status),
      comparison:
        baselineDiff === undefined
          ? undefined
          : { baseline_comparison: toBaselineComparison(baselineDiff) },
      terminalFailure,
    };

    let finalResult = terminalResultFor(facts, {
      status,
      expiredLimitMs: timedOut ? timeoutMs : undefined,
      failures,
      finishedCases: normalized.filter((c) => c.outcome !== 'cancelled').length,
    });

    yield* attempt('publish', () =>
      collector.emit({
        event: 'run_completed',
        data: { run_id: run.run_id, status, summary },
      }),
    );

    const publishResult = () => collector.emit({ event: 'result', data: finalResult });
    const emitted = yield* attempt('publish', publishResult);

    if (Exit.isFailure(emitted)) {
      // A terminal output failure cannot change the result already acknowledged by the store.
      finalResult = compactTerminalResult(finalResult, facts, status);
      yield* attempt('publish', publishResult);
    }

    const result: EvalExecutionResult<Payload> = {
      run,
      status,
      exit_code: finalResult.exit_code,
      summary,
      cases: records,
      events: collector.events,
      final_result: finalResult,
      can_release_cancellation_ownership:
        cleanupConfirmed && finalizationConfirmed && casePersistenceConfirmed,
      baseline_diff: baselineDiff,
      junit,
    };

    const causes = gatherCauses();
    const fatal = causes.find((c) => ordinaryError(c) === undefined);

    if (fatal) return yield* Effect.failCause(withEvidence(causes[0] ?? fatal, causes, result));

    return result;
  });

export { executeResolvedEvalPlan };
