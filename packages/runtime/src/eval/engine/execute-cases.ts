import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Queue from 'effect/Queue';
import { observe, ordinaryError, retainedCauses } from '../lifecycle.js';
import { AttestError, type EvalRun } from '@attest/contracts';
import { toMetricOutcomes } from '@attest/core';

import { EvalEngineError, safeErrorMessage } from '../errors.js';
import { normalizeCaseResult, normalizeInfrastructureFailure } from '../normalization.js';
import type {
  EvalCaseRecord,
  EvalCaseRunner,
  EvalCaseRunnerResult,
  EvalPersistenceAdapter,
  ResolvedEvalCase,
} from '../types.js';
import { createCaseScheduler } from './case-scheduler.js';
import type { EventCollector } from './event-collector.js';
import { createRunFailureRecorder } from './run-failures.js';

type SettledCase<Payload> = {
  resolvedCase: ResolvedEvalCase<Payload>;
  workerIndex: number;
  cancelledAtSettlement: boolean;
  cause?: Cause.Cause<Error>;
  result:
    { status: 'fulfilled'; value: EvalCaseRunnerResult } | { status: 'rejected'; reason: unknown };
};

type CaseExecutionState<Payload> = {
  records: EvalCaseRecord<Payload>[];
  durableRecords: EvalCaseRecord<Payload>[];
  persistenceConfirmed: boolean;
};

/** Everything one case task needs; the worker identity stays stable for the whole case. */
type CaseTask<Payload> = {
  run: Readonly<EvalRun>;
  runner: EvalCaseRunner<Payload>;
  signal: AbortSignal;
};

/** Publishes exactly one completion after the runner's entire lifecycle settles. */
const startCase = <Payload>(
  task: CaseTask<Payload>,
  resolvedCase: ResolvedEvalCase<Payload>,
  workerIndex: number,
) =>
  Effect.gen(function* () {
    const exit = yield* observe(() =>
      task.signal.aborted
        ? Effect.fail(new EvalEngineError({ reason: 'cancelled_before_admission' }))
        : task.runner.executeCase(task.run.run_id, resolvedCase, task.signal, { workerIndex }),
    );

    return {
      resolvedCase,
      workerIndex,
      cancelledAtSettlement: task.signal.aborted,
      cause: Exit.isFailure(exit) ? exit.cause : undefined,
      result: Exit.isSuccess(exit)
        ? { status: 'fulfilled' as const, value: exit.value }
        : {
            status: 'rejected' as const,
            reason: ordinaryError(exit.cause) ?? new Error('Eval case did not complete normally.'),
          },
    };
  });

/** Builds the stored record for one settled case, turning runner failures into infrastructure errors. */
const toCaseRecord = <Payload>(
  run: Readonly<EvalRun>,
  settled: SettledCase<Payload>,
  completionIndex: number,
): EvalCaseRecord<Payload> => {
  const { resolvedCase, result } = settled;

  if (result.status === 'fulfilled' && result.value.execution.caseId === resolvedCase.case_id) {
    const { execution, metrics } = result.value;

    return {
      kind: 'executed',
      resolved_case: resolvedCase,
      execution,
      metrics,
      normalized: normalizeCaseResult(resolvedCase, execution, metrics, completionIndex),
    };
  }

  const reason =
    result.status === 'rejected' ? result.reason : new EvalEngineError({ reason: 'case_mismatch' });

  const message = safeErrorMessage(reason, 'Eval case runner failed.');

  // Attest's own errors are written to be printed. A foreign message can quote a credential.
  const printable = reason instanceof AttestError || reason instanceof EvalEngineError;

  const error = {
    code: settled.cancelledAtSettlement ? ('cancelled' as const) : ('case_runner_failed' as const),
    message,
    public_message: printable
      ? message
      : 'The case runner failed. The stored case has its message.',
  };

  return {
    kind: 'infrastructure_error',
    resolved_case: resolvedCase,
    error,
    normalized: normalizeInfrastructureFailure(resolvedCase, {
      completionIndex,
      error,
      startedAt: run.created_at,
    }),
  };
};

/** Records each completion before advancing the ordered sink, retaining full callback Causes. */
const recordSettledCase = <Payload>(
  run: Readonly<EvalRun>,
  settled: SettledCase<Payload>,
  persistence: EvalPersistenceAdapter<Payload>,
  emit: EventCollector['emit'],
  state: CaseExecutionState<Payload>,
  recorder: ReturnType<typeof createRunFailureRecorder>,
) =>
  Effect.gen(function* () {
    const record = toCaseRecord(run, settled, state.records.length);
    state.records.push(record);

    if (settled.cause) recorder.record('case_evidence', settled.cause);

    if (settled.result.status === 'fulfilled') {
      for (const cause of retainedCauses(settled.result.value))
        recorder.record('case_evidence', cause);
    }

    const stored = yield* observe(() => persistence.recordCase(run.run_id, record));

    if (Exit.isFailure(stored)) {
      state.persistenceConfirmed = false;
      recorder.record(
        'case_storage',
        stored.cause,
        `${record.normalized.test_id}/${record.normalized.case_id}`,
      );
    } else state.durableRecords.push(record);

    const emitted = yield* observe(() =>
      emit({
        event: 'case_completed',
        data: {
          run_id: run.run_id,
          test_id: record.normalized.test_id,
          case_id: record.normalized.case_id,
          configured_index: record.normalized.configured_index,
          completion_index: record.normalized.completion_index,
          recorded: Exit.isFailure(stored) ? false : undefined,
          outcome: record.normalized.outcome,
          verdict: record.normalized.verdict,
          metrics: toMetricOutcomes(record.normalized.metric_results),
          reason: record.normalized.reason,
          turn_receipts:
            record.kind === 'executed'
              ? record.execution.diagnostics.storyTurns?.map(
                  ({ turn_id, turn_index, verdict, path }) => ({
                    turn_id,
                    turn_index,
                    verdict,
                    path,
                  }),
                )
              : undefined,
        },
      }),
    );

    if (Exit.isFailure(emitted)) recorder.record('case_event', emitted.cause);
  });

/**
 * In worker mode a failed case leaves its worker directory in an unknown state, so the rest of that
 * worker's batch is recorded as failed instead of running on top of it.
 */
const isWorkerUnusable = <Payload>({ result }: SettledCase<Payload>): boolean =>
  result.status === 'rejected' || result.value.execution.diagnostics.lifecycleError !== undefined;

/** Refills before persistence and joins every admitted case without interrupting siblings. */
const executeCases = <Payload>(
  run: Readonly<EvalRun>,
  cases: readonly ResolvedEvalCase<Payload>[],
  runner: EvalCaseRunner<Payload>,
  persistence: EvalPersistenceAdapter<Payload>,
  signal: AbortSignal,
  emit: EventCollector['emit'],
  recorder = createRunFailureRecorder(),
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const task = { run, runner, signal };
      const concurrency = Math.min(run.effective_command.resolved.concurrency, cases.length);
      const workerCount = run.effective_command.resolved.execution?.workers?.count;
      const scheduler = createCaseScheduler(cases, { concurrency, workerCount });
      const failedWorkers = new Set<number>();
      const pending = new Set<number>();
      const completions = yield* Queue.unbounded<SettledCase<Payload>>();

      const state: CaseExecutionState<Payload> = {
        records: [],
        durableRecords: [],
        persistenceConfirmed: true,
      };

      const schedule = () =>
        Effect.gen(function* () {
          for (let workerIndex = 0; workerIndex < concurrency; workerIndex++) {
            if (pending.has(workerIndex)) continue;
            const resolvedCase = scheduler.take(workerIndex);

            if (!resolvedCase) continue;

            const emitted = yield* observe(() =>
              emit({
                event: 'case_started',
                data: {
                  run_id: run.run_id,
                  test_id: resolvedCase.test_id,
                  case_id: resolvedCase.case_id,
                  configured_index: resolvedCase.configured_index,
                },
              }),
            );

            if (Exit.isFailure(emitted)) recorder.record('case_event', emitted.cause);

            pending.add(workerIndex);

            const operation = !failedWorkers.has(workerIndex)
              ? startCase(task, resolvedCase, workerIndex)
              : Effect.succeed<SettledCase<Payload>>({
                  resolvedCase,
                  workerIndex,
                  cancelledAtSettlement: signal.aborted,
                  result: {
                    status: 'rejected',
                    reason: new EvalEngineError({ reason: 'worker_unusable' }),
                  },
                });

            yield* Effect.forkScoped(
              Effect.gen(function* () {
                const settled = yield* operation;
                yield* Queue.offer(completions, settled);
              }),
              { uninterruptible: true },
            );
          }
        });

      yield* schedule();

      while (pending.size > 0) {
        const settled = yield* Queue.take(completions);
        pending.delete(settled.workerIndex);
        scheduler.release(settled.resolvedCase);

        if (workerCount !== undefined && isWorkerUnusable(settled))
          failedWorkers.add(settled.workerIndex);
        yield* schedule();
        yield* recordSettledCase(run, settled, persistence, emit, state, recorder);
      }

      return { ...state, failures: recorder.failures };
    }),
  );

export { executeCases };
