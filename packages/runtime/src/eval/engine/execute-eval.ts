import { toBaselineComparison, type RunDiff } from '@attest/core';
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import { withCancellationOwner } from '@attest/executor/lifecycle';
import { observe, ordinaryError, withEvidence } from '../lifecycle.js';
import type { EvalEvent } from '@attest/contracts';

import { EvalEngineError, isCleanupUncertain, safeErrorMessage } from '../errors.js';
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
  defaultTerminalFailure,
  preOrchestrationFailure,
  terminalResultFor,
  undeliveredResult,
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
  cleanupConfirmed: boolean;
  stepFailureCount: number;
};

/**
 * Lost case records or unconfirmed cleanup always fail a run: cancellation is not successful while
 * a runner may still own live child processes. Caller cancellation outranks other failures.
 */
const classifyRunStatus = (inputs: RunStatusInputs): EvalRunStatus => {
  if (!inputs.casePersistenceConfirmed || !inputs.cleanupConfirmed) return 'failed';

  if (inputs.callerCancelled || (!inputs.timedOut && inputs.hasCancelledCase)) return 'cancelled';

  if (inputs.timedOut || inputs.hasCaseError || inputs.stepFailureCount > 0) {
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

      return yield* early(
        'failed',
        safeErrorMessage(ordinaryError(created.cause), 'Eval run creation failed.'),
      );
    }

    const collector = createEventCollector(now, options.onEvent);
    const causes: Cause.Cause<Error>[] = [];
    const stepFailures: string[] = [];

    const attempt = <A>(operation: () => Effect.Effect<A, Error>, failure: string) =>
      Effect.gen(function* () {
        const exit = yield* observe(operation);

        if (Exit.isFailure(exit)) {
          causes.push(exit.cause);
          stepFailures.push(failure);
        }

        return exit;
      });

    let data: Extract<EvalEvent, { event: 'run_started' }>['data'] = {
      run_id: run.run_id,
      snapshot_hash: run.snapshot_hash,
      total_cases: plan.cases.length,
      concurrency: run.effective_command.resolved.concurrency,
      timeout_ms: run.effective_command.resolved.timeout_ms,
    };

    if (run.snapshot.selection)
      data = { ...data, selection: toSelectionResult(run.snapshot.selection) };

    const started = yield* attempt(
      () => collector.emit({ event: 'run_started', data }),
      'Eval start event emission failed.',
    );

    if (Exit.isFailure(started)) {
      const failed = yield* early(
        'failed',
        safeErrorMessage(ordinaryError(started.cause), 'Eval start event emission failed.'),
      );

      const finalized = yield* observe(() =>
        persistence.finalizeRun(run.run_id, 'failed', failed.summary),
      );

      failed.can_release_cancellation_ownership = Exit.isSuccess(finalized);

      const all = [
        ...causes,
        ...collector.causes,
        ...(Exit.isFailure(finalized) ? [finalized.cause] : []),
      ];

      const fatal = all.find((c) => ordinaryError(c) === undefined);

      if (fatal) return yield* Effect.failCause(withEvidence(all[0] ?? fatal, all, failed));

      return failed;
    }

    const deadline = new AbortController();

    const signal = options.signal
      ? AbortSignal.any([options.signal, deadline.signal])
      : deadline.signal;

    let records: EvalCaseRecord<Payload>[] = [];
    let casePersistenceConfirmed = true;
    yield* attempt(
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            // The Effect clock supports delays beyond the native timer limit. The scope stops the
            // deadline before runner cleanup even if admission or scheduling fails.
            yield* Effect.forkScoped(
              Effect.sleep(run.effective_command.resolved.timeout_ms).pipe(
                Effect.andThen(
                  Effect.sync(() =>
                    deadline.abort(new EvalEngineError({ reason: 'deadline_exceeded' })),
                  ),
                ),
              ),
              { startImmediately: true, uninterruptible: false },
            );
            yield* Effect.suspend(() => runner.beforeRun?.(run.run_id, signal) ?? Effect.void);

            const state = yield* executeCases(
              run,
              plan.cases,
              runner,
              persistence,
              signal,
              collector.emit,
            );

            records = state.records;
            causes.push(...state.causes);
            stepFailures.push(...state.stepFailures);
            casePersistenceConfirmed = state.persistenceConfirmed;
          }),
        ),
      'Eval orchestration failed.',
    );
    const timedOut = deadline.signal.aborted;

    const cleanup = yield* attempt(
      () => runner.cleanup?.(run.run_id) ?? Effect.void,
      'Eval runner cleanup failed.',
    );

    let cleanupConfirmed = Exit.isSuccess(cleanup);
    const normalized = records.map((r) => r.normalized);
    const summary = summarizeEvalCases(normalized);

    const statusInputs = (): RunStatusInputs => ({
      callerCancelled: isAborted(options.signal),
      timedOut,
      hasCancelledCase: normalized.some((c) => c.outcome === 'cancelled'),
      hasCaseError: normalized.some((c) => c.verdict === 'error'),
      casePersistenceConfirmed,
      cleanupConfirmed,
      stepFailureCount: stepFailures.length,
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
    if (
      baselineRunId !== undefined &&
      casePersistenceConfirmed &&
      normalized.length > 0 &&
      classifyRunStatus(statusInputs()) !== 'cancelled'
    ) {
      const baseline = options.baseline;

      if (!baseline) stepFailures.push('Baseline adapter is not configured.');
      else {
        const diff = yield* attempt(
          () => baseline.diffRuns({ baselineRunId, candidateRunId: run.run_id }),
          'Baseline diff failed.',
        );

        if (Exit.isSuccess(diff)) baselineDiff = diff.value;
      }
    }

    const publishJUnit = (status: EvalRunStatus) =>
      Effect.gen(function* () {
        if (
          junitPath === undefined ||
          (normalized.length === 0 && !run.effective_command.resolved.pass_gates?.length)
        )
          return;
        const artifacts = options.artifacts;

        if (!artifacts) {
          stepFailures.push('JUnit artifact writer is not configured.');

          return;
        }

        const published = yield* attempt(
          () =>
            Effect.gen(function* () {
              const payload = createEvalJUnitPayload(
                run.run_id,
                normalized,
                grade(status).passGates,
              );

              yield* artifacts.writeJUnitAtomically(junitPath, payload);

              return payload;
            }),
          'JUnit publication failed.',
        );

        if (Exit.isSuccess(published)) junit = published.value;
      });

    const artifactStatus = classifyRunStatus(statusInputs());
    yield* publishJUnit(artifactStatus);

    if (collector.sinkFailure()) stepFailures.push('Eval event delivery failed.');
    let status = classifyRunStatus(statusInputs());
    let finalizationConfirmed = true;

    const reconcile = () =>
      Effect.gen(function* () {
        status = 'failed';

        const exit = yield* attempt(
          () => persistence.finalizeRun(run.run_id, status, summary),
          'Eval run failure reconciliation failed.',
        );

        if (Exit.isFailure(exit)) finalizationConfirmed = false;
      });

    const finalized = yield* attempt(
      () => persistence.finalizeRun(run.run_id, status, summary),
      'Eval run finalization failed.',
    );

    if (Exit.isFailure(finalized)) {
      finalizationConfirmed = false;
      yield* reconcile();
    }

    const after = yield* attempt(
      () => runner.afterRun?.(run.run_id, status, summary) ?? Effect.void,
      'The after_run hook failed.',
    );

    if (Exit.isFailure(after)) {
      if (isCleanupUncertain(ordinaryError(after.cause))) cleanupConfirmed = false;
      yield* reconcile();
    }

    // Run hooks and finalization may fail after the first JUnit write. Refresh its gates
    // with the terminal status while retaining the same case evidence.
    if (
      junit !== undefined &&
      status !== artifactStatus &&
      run.effective_command.resolved.pass_gates?.length
    )
      yield* publishJUnit(status);

    const facts: RunResultFacts = {
      run,
      summary,
      failingCases: failingCasesOf(normalized),
      grading: grade(status),
      comparison:
        baselineDiff === undefined
          ? undefined
          : { baseline_comparison: toBaselineComparison(baselineDiff) },
      terminalFailure,
    };

    let finalResult = terminalResultFor(facts, { status, timedOut, stepFailures });

    const terminal = () =>
      Effect.gen(function* () {
        yield* collector.emit({
          event: 'run_completed',
          data: { run_id: run.run_id, status, summary },
        });
        yield* collector.emit({ event: 'result', data: finalResult });
      });

    const emitted = yield* attempt(terminal, 'Eval terminal event emission failed.');

    if (Exit.isFailure(emitted)) {
      yield* reconcile();
      finalResult = undeliveredResult(facts);

      if (collector.events.at(-1)?.event === 'run_completed') collector.events.pop();
      yield* attempt(terminal, 'Eval terminal event emission failed.');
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

    causes.push(...collector.causes);
    const fatal = causes.find((c) => ordinaryError(c) === undefined);

    if (fatal) return yield* Effect.failCause(withEvidence(causes[0] ?? fatal, causes, result));

    return result;
  });

export { executeResolvedEvalPlan };
