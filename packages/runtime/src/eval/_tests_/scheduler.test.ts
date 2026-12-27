import * as Effect from 'effect/Effect';
import { parseWithSchema, evalEventStreamSchema } from '@tasdiq/contracts';
import { describe, expect, it, vi } from 'vitest';
import { deferred, type Deferred } from '../../_tests_/support/deferred.js';
import { executeResolvedEvalPlan } from '../engine/execute-eval.js';
import { executeCases } from '../engine/execute-cases.js';
import type { EvalCaseRunner, EvalCaseRunnerResult, ResolvedEvalPlan } from '../types.js';
import {
  completedExecution,
  createClock,
  createPersistence,
  createPlan,
  failingMetric,
  passingMetric,
} from './support/eval-fixtures.js';
import { TestFailure, toTestFailure } from '../../_tests_/support/test-failure.js';

/** A runner whose cases finish only when the test completes them, recording start order. */
const controlledRunner = (plan: ResolvedEvalPlan<string>) => {
  const pending = new Map<string, Deferred<EvalCaseRunnerResult>>();

  const starts: {
    caseId: string;
    workerIndex: number;
  }[] = [];

  const runner: EvalCaseRunner<string> = {
    executeCase: (_runId, resolvedCase, _signal, context) =>
      Effect.gen(function* () {
        starts.push({ caseId: resolvedCase.case_id, workerIndex: context.workerIndex });
        const completion = deferred<EvalCaseRunnerResult>();
        pending.set(resolvedCase.case_id, completion);

        return yield* Effect.tryPromise({
          try: () => completion.promise,
          catch: toTestFailure,
        });
      }),
  };

  const complete = (caseId: string, metrics = [passingMetric()]): void => {
    const resolvedCase = plan.cases.find(({ case_id }) => case_id === caseId);

    if (resolvedCase === undefined) throw new Error(`Unknown case ${caseId}.`);
    pending.get(caseId)?.resolve(completedExecution(resolvedCase, metrics));
  };

  const startedIds = () => starts.map(({ caseId }) => caseId);

  return { runner, starts, startedIds, complete };
};

describe('case scheduling', () => {
  it('retains completion order while the persistence sink is blocked', async () => {
    const plan = createPlan(['first', 'second', 'third'], { concurrency: 3 });
    const control = controlledRunner(plan);
    const persistence = createPersistence();
    const persistenceStarted = deferred<void>();
    const releasePersistence = deferred<void>();
    const thirdFinished = deferred<void>();
    persistence.recordCase.mockImplementationOnce(() =>
      Effect.gen(function* () {
        persistenceStarted.resolve();
        yield* Effect.tryPromise({
          try: () => releasePersistence.promise,
          catch: toTestFailure,
        });
      }),
    );

    const runner: EvalCaseRunner<string> = {
      executeCase: (...args) =>
        Effect.gen(function* () {
          const result = yield* control.runner.executeCase(...args);

          if (args[1].case_id === 'third') thirdFinished.resolve();

          return result;
        }),
    };

    const execution = Effect.runPromise(
      executeCases(
        plan.run,
        plan.cases,
        runner,
        persistence.adapter,
        new AbortController().signal,
        () => Effect.void,
      ),
    );

    await vi.waitFor(() => expect(control.startedIds()).toHaveLength(3));
    control.complete('first');
    await persistenceStarted.promise;
    control.complete('third');
    await thirdFinished.promise;
    control.complete('second');
    releasePersistence.resolve();
    const result = await execution;
    expect(result.records.map(({ normalized }) => normalized.case_id)).toEqual([
      'first',
      'third',
      'second',
    ]);
    expect(result.records.map(({ normalized }) => normalized.completion_index)).toEqual([0, 1, 2]);
  });
  it('bounds concurrency while retaining observed completion order and configured indexes', async () => {
    const plan = createPlan(['case-zero', 'case-one', 'case-two']);
    const control = controlledRunner(plan);
    const persistence = createPersistence();

    const execution = Effect.runPromise(
      executeResolvedEvalPlan(plan, control.runner, persistence.adapter, {
        now: createClock(),
      }),
    );

    await vi.waitFor(() => expect(control.startedIds()).toEqual(['case-zero', 'case-one']));
    control.complete('case-one');
    await vi.waitFor(() => expect(control.startedIds()).toHaveLength(3));
    control.complete('case-two');
    await vi.waitFor(() => expect(persistence.recordCase).toHaveBeenCalledTimes(2));
    control.complete('case-zero', [failingMetric()]);
    const result = await execution;
    const completions = result.events.filter((event) => event.event === 'case_completed');
    expect(completions.map(({ data }) => data.case_id)).toEqual([
      'case-one',
      'case-two',
      'case-zero',
    ]);
    expect(completions.map(({ data }) => data.configured_index)).toEqual([1, 2, 0]);
    expect(completions.map(({ data }) => data.completion_index)).toEqual([0, 1, 2]);
    expect(control.starts.map(({ workerIndex }) => workerIndex)).toEqual([0, 1, 1]);
    expect(result).toMatchObject({
      status: 'completed',
      exit_code: 1,
      summary: { total_cases: 3, passed_cases: 2, failed_cases: 1, error_cases: 0 },
    });
    expect(parseWithSchema(evalEventStreamSchema, result.events).ok).toBe(true);
  });
  it('runs balanced contiguous batches concurrently and each worker batch sequentially', async () => {
    const plan = createPlan(
      Array.from({ length: 7 }, (_, index) => `case-${String(index)}`),
      { concurrency: 3, workers: 3 },
    );

    const control = controlledRunner(plan);

    const execution = Effect.runPromise(
      executeResolvedEvalPlan(plan, control.runner, createPersistence().adapter, {
        now: createClock(),
      }),
    );

    await vi.waitFor(() => expect(control.startedIds()).toEqual(['case-0', 'case-3', 'case-5']));
    control.complete('case-3');
    await vi.waitFor(() =>
      expect(control.starts.at(-1)).toEqual({ caseId: 'case-4', workerIndex: 1 }),
    );
    control.complete('case-5');
    await vi.waitFor(() =>
      expect(control.starts.at(-1)).toEqual({ caseId: 'case-6', workerIndex: 2 }),
    );
    control.complete('case-4');
    control.complete('case-6');
    control.complete('case-0');
    await vi.waitFor(() =>
      expect(control.starts.at(-1)).toEqual({ caseId: 'case-1', workerIndex: 0 }),
    );
    control.complete('case-1');
    await vi.waitFor(() =>
      expect(control.starts.at(-1)).toEqual({ caseId: 'case-2', workerIndex: 0 }),
    );
    control.complete('case-2');
    expect(await execution).toMatchObject({ status: 'completed', exit_code: 0 });
  });
  it('records the rest of a worker batch as failed once one of its cases fails', async () => {
    const plan = createPlan(['a', 'b', 'c', 'd'], { concurrency: 2, workers: 2 });

    const executeCase = vi.fn<EvalCaseRunner<string>['executeCase']>((_runId, resolvedCase) =>
      resolvedCase.case_id === 'a'
        ? Effect.fail(new TestFailure({ message: 'worker directory corrupted' }))
        : Effect.succeed(completedExecution(resolvedCase, [passingMetric()])),
    );

    const result = await Effect.runPromise(
      executeResolvedEvalPlan(plan, { executeCase }, createPersistence().adapter, {
        now: createClock(),
      }),
    );

    expect(executeCase.mock.calls.map(([, resolvedCase]) => resolvedCase.case_id).sort()).toEqual([
      'a',
      'c',
      'd',
    ]);
    const skipped = result.cases.find(({ resolved_case }) => resolved_case.case_id === 'b');
    expect(skipped).toMatchObject({
      kind: 'infrastructure_error',
      error: {
        code: 'case_runner_failed',
        message: 'An earlier case on this worker failed, so this case did not run.',
      },
    });
  });
  it('admits the earliest eligible test queue while another test is at its cap', async () => {
    const plan = createPlan(
      [
        { caseId: 'a-1', testId: 'a' },
        { caseId: 'a-2', testId: 'a' },
        { caseId: 'b-1', testId: 'b' },
        { caseId: 'c-1', testId: 'c' },
      ],
      { concurrency: 3, testConcurrency: 1 },
    );

    const control = controlledRunner(plan);
    const persistence = createPersistence();

    const execution = Effect.runPromise(
      executeCases(
        plan.run,
        plan.cases,
        control.runner,
        persistence.adapter,
        new AbortController().signal,
        () => Effect.void,
      ),
    );

    await vi.waitFor(() => expect(control.startedIds()).toEqual(['a-1', 'b-1', 'c-1']));
    control.complete('b-1');
    await vi.waitFor(() => expect(persistence.recordCase).toHaveBeenCalledOnce());
    expect(control.startedIds()).toEqual(['a-1', 'b-1', 'c-1']);
    control.complete('a-1');
    await vi.waitFor(() => expect(control.startedIds().at(-1)).toBe('a-2'));
    control.complete('c-1');
    control.complete('a-2');
    const result = await execution;
    expect(result.records).toHaveLength(4);
    expect(result.persistenceConfirmed).toBe(true);
  });
  it('drains and records every case after a completion event fails', async () => {
    const plan = createPlan(['one', 'two', 'three']);
    const persistence = createPersistence();

    const result = await Effect.runPromise(
      executeCases(
        plan.run,
        plan.cases,
        { executeCase: (_runId, resolvedCase) => Effect.succeed(completedExecution(resolvedCase)) },
        persistence.adapter,
        new AbortController().signal,
        (event) => {
          if (event.event === 'case_completed')
            return Effect.fail(new TestFailure({ message: 'event is too large' }));

          return Effect.void;
        },
      ),
    );

    expect(result.records).toHaveLength(3);
    expect(result.failures.map(({ message }) => message)).toEqual(
      Array(3).fill('Eval case event emission failed.'),
    );
    expect(persistence.recordCase).toHaveBeenCalledTimes(3);
  });
  it('classifies rejection from settlement time and does not invoke queued work after abort', async () => {
    const plan = createPlan(['settled-before-abort', 'queued-at-abort'], { concurrency: 1 });
    const controller = new AbortController();
    const secondStart = deferred<void>();
    const releaseSecondStart = deferred<void>();

    const executeCase = vi
      .fn<EvalCaseRunner<string>['executeCase']>()
      .mockReturnValue(Effect.fail(new TestFailure({ message: 'failed before abort' })));

    const execution = Effect.runPromise(
      executeCases(
        plan.run,
        plan.cases,
        { executeCase },
        createPersistence().adapter,
        controller.signal,
        (event) =>
          Effect.gen(function* () {
            if (event.event === 'case_started' && event.data.case_id === 'queued-at-abort') {
              secondStart.resolve();
              yield* Effect.tryPromise({
                try: () => releaseSecondStart.promise,
                catch: toTestFailure,
              });
            }
          }),
      ),
    );

    await secondStart.promise;
    controller.abort(new Error('cancel remaining work'));
    releaseSecondStart.resolve();
    const result = await execution;
    expect(executeCase).toHaveBeenCalledOnce();
    expect(result.records.map(({ normalized }) => normalized.outcome)).toEqual([
      'invocation_error',
      'cancelled',
    ]);
  });
});
