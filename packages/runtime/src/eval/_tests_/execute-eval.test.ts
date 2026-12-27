import * as Effect from 'effect/Effect';
import { parseWithSchema, evalEventStreamSchema } from '@tasdiq/contracts';
import { describe, expect, it, vi } from 'vitest';
import { deferred } from '../../_tests_/support/deferred.js';
import { createEventCollector } from '../engine/event-collector.js';
import { executeResolvedEvalPlan } from '../engine/execute-eval.js';
import { summarizeEvalCases } from '../normalization.js';
import type { EvalArtifactWriter, EvalCaseRunner } from '../types.js';
import {
  BASELINE_RUN_ID,
  completedExecution,
  createClock,
  createPersistence,
  createPlan,
  errorMetric,
  failedExecution,
  failingMetric,
  passingMetric,
  regressionDiff,
  RUN_ID,
  waitForAbort,
} from './support/eval-fixtures.js';
import { TestFailure, toTestFailure } from '../../_tests_/support/test-failure.js';

type Persistence = ReturnType<typeof createPersistence>;

describe('executeResolvedEvalPlan', () => {
  it('keeps a real cleanup failure when another cleanup is only uncertain', async () => {
    const uncertain = Object.assign(new Error('Could not confirm cleanup.'), {
      cleanupConfirmed: false,
    });

    const mixed = new AggregateError([uncertain, new Error('Cleanup request failed.')]);

    const result = await Effect.runPromise(
      executeResolvedEvalPlan(
        createPlan(['passing']),
        {
          executeCase: (_runId, selected) =>
            Effect.succeed(completedExecution(selected, [passingMetric()])),
          cleanup: () => Effect.fail(mixed),
        },
        createPersistence().adapter,
        { now: createClock() },
      ),
    );

    expect(result).toMatchObject({ status: 'failed', exit_code: 4 });
  });

  it('keeps a committed verdict when terminal details exceed the event cap', async () => {
    const plan = createPlan(['passing']);
    const effectiveCommand = plan.run.effective_command;
    const persistence = createPersistence();

    const result = await Effect.runPromise(
      executeResolvedEvalPlan(
        {
          ...plan,
          run: {
            ...plan.run,
            effective_command: {
              ...effectiveCommand,
              resolved: {
                ...effectiveCommand.resolved,
                agent_ids: Array.from(
                  { length: 256 },
                  (_, index) => `agent-${index}-${'a'.repeat(72)}`,
                ),
              },
            },
          },
        },
        {
          executeCase: (_runId, selected) =>
            Effect.succeed(completedExecution(selected, [passingMetric()])),
        },
        persistence.adapter,
        { now: createClock() },
      ),
    );

    expect(result).toMatchObject({ status: 'completed', exit_code: 0 });
    expect(persistence.finalizeRun).toHaveBeenCalledOnce();
    expect(result.events.at(-1)).toMatchObject({
      event: 'result',
      data: { result: { ok: true, result: { verdict: 'pass' } } },
    });
  });

  it('lists failing cases when a pass gate still passes the run', async () => {
    const plan = createPlan(['matching', 'mismatch']);
    const effectiveCommand = plan.run.effective_command;

    const run = {
      ...plan.run,
      effective_command: {
        ...effectiveCommand,
        resolved: {
          ...effectiveCommand.resolved,
          pass_gates: [{ test_id: 'refund', gate: { minimum_pass_rate: 0.5 } }],
        },
      },
    };

    const result = await Effect.runPromise(
      executeResolvedEvalPlan(
        { ...plan, run },
        {
          executeCase: (_runId, resolvedCase) =>
            Effect.succeed(
              completedExecution(resolvedCase, [
                resolvedCase.case_id === 'matching' ? passingMetric() : failingMetric(),
              ]),
            ),
        },
        createPersistence().adapter,
        { now: createClock() },
      ),
    );

    expect(result.final_result).toMatchObject({
      exit_code: 0,
      result: { ok: true, result: { verdict: 'pass', failing_cases: [{ case_id: 'mismatch' }] } },
    });
    expect(parseWithSchema(evalEventStreamSchema, result.events).ok).toBe(true);
  });

  it('counts an executed metric error and omits a metric skipped without agent output', () => {
    const summary = summarizeEvalCases([
      {
        verdict: 'fail',
        metric_results: [
          {
            metricName: 'correct',
            kind: 'assertion',
            status: 'error',
            durationMs: 0,
            error: { kind: 'skipped_no_output', message: 'The agent supplied no output.' },
          },
        ],
      },
      { verdict: 'error', metric_results: [errorMetric()] },
    ]);

    expect(summary.metric_error_count).toBe(1);
  });

  it.each([false, true])(
    'returns a failed result when the start event exceeds its cap, with finalization failure %s',
    async (finalizationFails) => {
      let plan = createPlan(['case-zero']);
      plan = {
        ...plan,
        run: {
          ...plan.run,
          snapshot: {
            ...plan.run.snapshot,
            selection: {
              total_cases: 1,
              matched_cases: 1,
              selected_cases: 1,
              sample: { count: 1, seed: 'x'.repeat(20000), algorithm: 'hash-rank-v1' },
            },
          },
        },
      };
      const persistence = createPersistence();

      if (finalizationFails) {
        persistence.finalizeRun.mockReturnValue(
          Effect.fail(new TestFailure({ message: 'row remains running' })),
        );
      }

      const beforeRun = vi.fn(() => Effect.void);
      const executeCase = vi.fn<EvalCaseRunner<string>['executeCase']>();

      const result = await Effect.runPromise(
        executeResolvedEvalPlan(plan, { beforeRun, executeCase }, persistence.adapter, {
          now: createClock(),
        }),
      );

      expect(result).toMatchObject({
        status: 'failed',
        exit_code: 4,
        cases: [],
        can_release_cancellation_ownership: !finalizationFails,
      });
      expect(persistence.finalizeRun).toHaveBeenCalledWith(RUN_ID, 'failed', result.summary);
      expect(beforeRun).not.toHaveBeenCalled();
      expect(executeCase).not.toHaveBeenCalled();
      expect(parseWithSchema(evalEventStreamSchema, result.events).ok).toBe(true);
    },
  );
  it('rejects invalid global concurrency before persistence or case scheduling', async () => {
    const persistence = createPersistence();
    const executeCase = vi.fn<EvalCaseRunner<string>['executeCase']>();

    const result = await Effect.runPromise(
      executeResolvedEvalPlan(
        createPlan(['case-zero'], { concurrency: 0 }),
        { executeCase },
        persistence.adapter,
        { now: createClock() },
      ),
    );

    expect(result).toMatchObject({ status: 'failed', exit_code: 4, cases: [] });
    expect(persistence.createRun).not.toHaveBeenCalled();
    expect(executeCase).not.toHaveBeenCalled();
  });
  it('observes cancellation that arrives while run creation is in flight', async () => {
    const persistence = createPersistence();
    const creation = deferred<void>();
    persistence.createRun.mockReturnValueOnce(
      Effect.tryPromise({
        try: () => creation.promise,
        catch: toTestFailure,
      }),
    );
    const controller = new AbortController();
    const executeCase = vi.fn<EvalCaseRunner<string>['executeCase']>(waitForAbort);

    const pending = Effect.runPromise(
      executeResolvedEvalPlan(createPlan(['case-zero']), { executeCase }, persistence.adapter, {
        now: createClock(),
        signal: controller.signal,
      }),
    );

    await vi.waitFor(() => expect(persistence.createRun).toHaveBeenCalledOnce());
    controller.abort(new Error('cancel during create'));
    creation.resolve(undefined);
    expect((await pending).status).toBe('cancelled');
    expect(executeCase).not.toHaveBeenCalled();
  });
  it('propagates cancellation to active and queued work, drains it, and cleans up once', async () => {
    const controller = new AbortController();
    const observedSignals: AbortSignal[] = [];
    const cleanup = vi.fn(() => Effect.void);

    const runner: EvalCaseRunner<string> = {
      executeCase: (runId, resolvedCase, signal, context) =>
        Effect.gen(function* () {
          observedSignals.push(signal);

          return yield* waitForAbort(runId, resolvedCase, signal, context);
        }),
      cleanup,
    };

    const execution = Effect.runPromise(
      executeResolvedEvalPlan(
        createPlan(['case-zero', 'case-one', 'case-two']),
        runner,
        createPersistence().adapter,
        { signal: controller.signal, now: createClock() },
      ),
    );

    await vi.waitFor(() => expect(observedSignals).toHaveLength(2));
    controller.abort(new Error('user interrupted'));
    const result = await execution;
    expect(observedSignals).toHaveLength(2);
    expect(observedSignals.every(({ aborted }) => aborted)).toBe(true);
    expect(result).toMatchObject({ status: 'cancelled', exit_code: 130 });
    expect(result.cases).toHaveLength(3);
    expect(cleanup).toHaveBeenCalledOnce();
    expect(parseWithSchema(evalEventStreamSchema, result.events).ok).toBe(true);
  });
  it.each([
    {
      failure: 'runner cleanup rejects',
      runner: { cleanup: () => Effect.fail(new TestFailure({ message: 'child still live' })) },
      arrange: (): void => undefined,
    },
    {
      failure: 'after_run reports uncertain cleanup',
      runner: {
        afterRun: () =>
          Effect.fail(
            Object.assign(new Error('hook child may still be live'), { cleanupConfirmed: false }),
          ),
      },
      arrange: (): void => undefined,
    },
    {
      failure: 'finalization keeps failing',
      runner: {},
      arrange: (persistence: Persistence): void =>
        void persistence.finalizeRun.mockReturnValue(
          Effect.fail(new TestFailure({ message: 'row remains running' })),
        ),
    },
  ])(
    'keeps the primary result and retains cancellation ownership when $failure',
    async (scenario) => {
      const controller = new AbortController();
      const persistence = createPersistence();
      scenario.arrange(persistence);
      const executeCase = vi.fn(waitForAbort);
      const runner: EvalCaseRunner<string> = { executeCase, ...scenario.runner };

      const execution = Effect.runPromise(
        executeResolvedEvalPlan(createPlan(['case-zero']), runner, persistence.adapter, {
          signal: controller.signal,
          now: createClock(),
        }),
      );

      await vi.waitFor(() => expect(executeCase).toHaveBeenCalledOnce());
      controller.abort(new Error('user interrupted'));
      const result = await execution;
      const status = scenario.failure === 'finalization keeps failing' ? 'failed' : 'cancelled';
      expect(result).toMatchObject({
        status,
        exit_code: status === 'failed' ? 4 : 130,
        can_release_cancellation_ownership: false,
      });
      const finalization = persistence.finalizeRun.mock.calls.at(-1);
      expect(finalization?.slice(0, 3)).toEqual([RUN_ID, status, result.summary]);

      if (scenario.failure === 'after_run reports uncertain cleanup')
        expect(finalization?.[3]).toEqual({
          code: 'hook_failed',
          message: 'The after_run hook failed.',
        });
      expect(parseWithSchema(evalEventStreamSchema, result.events).ok).toBe(true);
    },
  );
  it('fails and retains cancellation ownership when any case record is not durable', async () => {
    const controller = new AbortController();
    const persistence = createPersistence();
    persistence.recordCase.mockReturnValue(
      Effect.fail(new TestFailure({ message: 'case row unavailable' })),
    );
    const executeCase = vi.fn(waitForAbort);

    const execution = Effect.runPromise(
      executeResolvedEvalPlan(
        createPlan(['active', 'queued'], { concurrency: 1 }),
        { executeCase },
        persistence.adapter,
        { signal: controller.signal },
      ),
    );

    await vi.waitFor(() => expect(executeCase).toHaveBeenCalledOnce());
    controller.abort(new Error('caller cancelled'));
    const result = await execution;
    expect(result).toMatchObject({ status: 'failed', can_release_cancellation_ownership: false });
    expect(result.cases).toHaveLength(2);
    expect(result.summary.total_cases).toBe(0);
    const terminal = result.final_result.result;
    expect(terminal.ok ? '' : terminal.error.message).toContain('refund/active');
    expect(persistence.finalizeRun).toHaveBeenLastCalledWith(RUN_ID, 'failed', result.summary);
  });
  it('classifies a whole-run deadline as infrastructure even when runners return cancelled outcomes', async () => {
    const cleanup = vi.fn(() => Effect.void);

    const result = await Effect.runPromise(
      executeResolvedEvalPlan(
        createPlan(['case-zero'], { timeoutMs: 1 }),
        { executeCase: waitForAbort, cleanup },
        createPersistence().adapter,
        { now: createClock() },
      ),
    );

    expect(result).toMatchObject({
      status: 'failed',
      exit_code: 4,
      final_result: {
        exit_code: 4,
        result: {
          ok: false,
          error: {
            code: 'run_failed',
            message:
              'The run reached its 1ms limit with 0 of 1 cases done. Pass a longer --timeout, or remove defaults.eval_timeout_ms from the project or test.',
          },
        },
      },
    });
    expect(cleanup).toHaveBeenCalledOnce();
  });
  it('does not expire a deadline beyond the native timer range', async () => {
    const result = await Effect.runPromise(
      executeResolvedEvalPlan(
        createPlan(['case-zero'], { timeoutMs: 2 ** 31 }),
        {
          executeCase: (_runId, resolvedCase, signal) =>
            Effect.gen(function* () {
              yield* Effect.sleep(25);
              expect(signal.aborted).toBe(false);

              return completedExecution(resolvedCase);
            }),
        },
        createPersistence().adapter,
      ),
    );

    expect(result.status).toBe('completed');
  });
  it('keeps runner and invocation failures distinct from completed cases', async () => {
    const plan = createPlan(['runner-rejects', 'invocation-fails', 'passes'], { concurrency: 3 });

    const runner: EvalCaseRunner<string> = {
      executeCase: (_runId, resolvedCase) =>
        Effect.gen(function* () {
          if (resolvedCase.case_id === 'runner-rejects')
            return yield* Effect.fail(new TestFailure({ message: 'synchronous throw' }));

          return yield* Effect.succeed(
            resolvedCase.case_id === 'invocation-fails'
              ? failedExecution(resolvedCase)
              : completedExecution(resolvedCase, [passingMetric()]),
          );
        }),
    };

    const result = await Effect.runPromise(
      executeResolvedEvalPlan(plan, runner, createPersistence().adapter, {
        now: createClock(),
      }),
    );

    expect(result).toMatchObject({ status: 'failed', exit_code: 4 });
    expect(result.summary).toEqual({
      total_cases: 3,
      passed_cases: 1,
      failed_cases: 0,
      error_cases: 2,
      metric_error_count: 0,
    });
    expect(result.cases.map(({ kind }) => kind).sort()).toEqual([
      'executed',
      'executed',
      'infrastructure_error',
    ]);
    expect(parseWithSchema(evalEventStreamSchema, result.events).ok).toBe(true);
  });
  it('keeps runner failure details in case evidence and out of the public terminal result', async () => {
    const sensitiveMessage =
      'provider failed for https://alice:super-secret@example.test/api?token=top-secret';

    const result = await Effect.runPromise(
      executeResolvedEvalPlan(
        createPlan(['case-zero']),
        { executeCase: () => Effect.fail(new TestFailure({ message: sensitiveMessage })) },
        createPersistence().adapter,
        { now: createClock() },
      ),
    );

    expect(result.cases).toMatchObject([
      { kind: 'infrastructure_error', error: { message: sensitiveMessage } },
    ]);
    expect(result.final_result).toMatchObject({
      exit_code: 4,
      result: {
        ok: false,
        error: {
          code: 'run_failed',
          message: '1 of 1 cases errored.',
          details: {
            status: 'failed',
            summary: { total_cases: 1, error_cases: 1 },
            failing_cases: [
              {
                case_id: 'case-zero',
                verdict: 'error',
                reason:
                  'case_runner_failed: The case runner failed. The stored case has its message.',
              },
            ],
            omitted_failing_cases: 0,
          },
        },
      },
    });
    expect(JSON.stringify(result.events)).not.toContain('secret');
  });
  it.each([
    [['input_mapping_failed', 'missing_credentials'], false],
    [['input_mapping_failed', 'network'], true],
  ] as const)('answers retryable for cases that end in %j', async (codes, retryable) => {
    const cases = codes.map((code) => code.replaceAll('_', '-'));

    const result = await Effect.runPromise(
      executeResolvedEvalPlan(
        createPlan(cases),
        {
          executeCase: (_runId, resolvedCase) =>
            Effect.succeed(
              failedExecution(
                resolvedCase,
                'invocation_error',
                codes[resolvedCase.configured_index],
              ),
            ),
        },
        createPersistence().adapter,
      ),
    );

    expect(result.final_result.result).toMatchObject({ error: { code: 'run_failed', retryable } });
  });
  it.each([
    ['evaluated metric failure', failingMetric(), 'completed', 1, 1, 0],
    ['metric execution error', errorMetric(), 'failed', 4, 0, 1],
  ] as const)(
    'classifies %s without conflating failure and infrastructure error',
    async (_label, metric, status, exitCode, failedCases, errorCases) => {
      const result = await Effect.runPromise(
        executeResolvedEvalPlan(
          createPlan(['case-zero']),
          {
            executeCase: (_runId, resolvedCase) =>
              Effect.succeed(completedExecution(resolvedCase, [metric])),
          },
          createPersistence().adapter,
          { now: createClock() },
        ),
      );

      expect(result).toMatchObject({ status, exit_code: exitCode });
      expect(result.summary).toMatchObject({
        failed_cases: failedCases,
        error_cases: errorCases,
        metric_error_count: errorCases,
      });
    },
  );
  it('says why each case did not pass, in configured order, in events and the final result', async () => {
    const laterCompleted = deferred<void>();

    const result = await Effect.runPromise(
      executeResolvedEvalPlan(
        createPlan(['passes', 'fails', 'fails-later']),
        {
          executeCase: (_runId, resolvedCase) =>
            Effect.promise(async () => {
              if (resolvedCase.case_id === 'fails') await laterCompleted.promise;

              return completedExecution(resolvedCase, [
                resolvedCase.case_id === 'passes' ? passingMetric() : failingMetric(),
              ]);
            }),
        },
        createPersistence().adapter,
        {
          now: createClock(),
          onEvent: (event) =>
            Effect.sync(() => {
              if (event.event === 'case_completed' && event.data.case_id === 'fails-later')
                laterCompleted.resolve();
            }),
        },
      ),
    );

    const reasons = result.events.flatMap((event) =>
      event.event === 'case_completed' ? [[event.data.case_id, event.data.reason]] : [],
    );

    expect(reasons).toEqual([
      ['passes', undefined],
      ['fails-later', 'correct failed: expected mismatch'],
      ['fails', 'correct failed: expected mismatch'],
    ]);
    expect(result.final_result).toMatchObject({
      exit_code: 1,
      result: {
        result: {
          failing_cases: [
            { case_id: 'fails', verdict: 'fail', reason: 'correct failed: expected mismatch' },
            { case_id: 'fails-later' },
          ],
          omitted_failing_cases: 0,
        },
      },
    });
    expect(parseWithSchema(evalEventStreamSchema, result.events).ok).toBe(true);
  });
  it('keeps the reason of a case whose story turns do not fit the event', async () => {
    const collector = createEventCollector(createClock(), undefined);

    await Effect.runPromise(
      collector.emit({
        event: 'case_completed',
        data: {
          run_id: RUN_ID,
          test_id: 'test-one',
          case_id: 'case-zero',
          configured_index: 0,
          completion_index: 0,
          outcome: 'completed',
          verdict: 'fail',
          reason: 'correct: expected mismatch',
          turn_receipts: Array.from({ length: 200 }, (_, turn_index) => ({
            turn_id: `turn-${turn_index}`,
            turn_index,
            verdict: 'fail',
            path: `artifacts/${'x'.repeat(100)}`,
          })),
        },
      }),
    );

    expect(collector.events).toMatchObject([
      { data: { reason: 'correct: expected mismatch', turn_receipts: undefined } },
    ]);
  });
  it('returns the baseline diff and atomically publishes deterministic JUnit payload bytes', async () => {
    const diff = regressionDiff();
    const diffRuns = vi.fn(() => Effect.succeed(diff));
    const writeJUnitAtomically = vi.fn(() => Effect.void);

    const result = await Effect.runPromise(
      executeResolvedEvalPlan(
        createPlan(['case-zero'], { baseline: true, junit: true }),
        {
          executeCase: (_runId, resolvedCase) =>
            Effect.succeed(completedExecution(resolvedCase, [passingMetric()])),
        },
        createPersistence().adapter,
        { now: createClock(), baseline: { diffRuns }, artifacts: { writeJUnitAtomically } },
      ),
    );

    expect(result.exit_code).toBe(0);
    expect(result.baseline_diff).toEqual(diff);
    expect(result.junit?.sha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(result.junit?.contents).toContain('<testsuite name="refund" tests="1"');
    expect(diffRuns).toHaveBeenCalledWith({
      baselineRunId: BASELINE_RUN_ID,
      candidateRunId: RUN_ID,
    });
    expect(writeJUnitAtomically).toHaveBeenCalledWith('artifacts/results.xml', result.junit);
  });
  it('fits the final result in one event when every id, seed and reason has its longest size', async () => {
    const testId = 't'.repeat(200);
    const caseIds = Array.from({ length: 30 }, (_, index) => `c${index}-`.padEnd(200, 'c'));

    const plan = createPlan(
      caseIds.map((caseId) => ({ caseId, testId })),
      { baseline: true },
    );

    const total = caseIds.length;

    plan.run = {
      ...plan.run,
      snapshot: {
        ...plan.run.snapshot,
        selection: {
          total_cases: total,
          matched_cases: total,
          selected_cases: total,
          sample: { count: total, seed: '界'.repeat(200), algorithm: 'hash-rank-v1' },
        },
      },
    };

    const result = await Effect.runPromise(
      executeResolvedEvalPlan(
        plan,
        {
          executeCase: (_runId, resolvedCase) =>
            Effect.succeed(
              completedExecution(resolvedCase, [
                { ...failingMetric(), rationale: '界'.repeat(1000) },
              ]),
            ),
        },
        createPersistence().adapter,
        {
          now: createClock(),
          baseline: { diffRuns: () => Effect.succeed(regressionDiff(caseIds, testId)) },
        },
      ),
    );

    expect(result).toMatchObject({ status: 'completed', exit_code: 1 });
    expect(parseWithSchema(evalEventStreamSchema, result.events).ok).toBe(true);

    if (!result.final_result.result.ok) throw new Error('Expected a completed run.');

    // Each list names what fits and counts the rest.
    const lists = result.final_result.result.result;

    if (lists.verdict !== 'fail') throw new Error('Expected a failing verdict.');
    expect(lists.failing_cases.length + lists.omitted_failing_cases).toBe(total);
    expect(lists.sampled_cases!.length + lists.omitted_sampled_cases!).toBe(total);
    const comparison = lists.baseline_comparison!;
    expect(comparison.regressed_cases.length + comparison.omitted_regressed_cases).toBe(total);

    for (const listed of [lists.failing_cases, lists.sampled_cases!, comparison.regressed_cases])
      expect(listed.length).toBeGreaterThan(0);
  });
  it('classifies an atomic JUnit write failure as infrastructure and still emits one final result', async () => {
    const persistence = createPersistence();

    const result = await Effect.runPromise(
      executeResolvedEvalPlan(
        createPlan(['case-zero'], { baseline: true, junit: true }),
        {
          executeCase: (_runId, resolvedCase) =>
            Effect.succeed(completedExecution(resolvedCase, [passingMetric()])),
        },
        persistence.adapter,
        {
          now: createClock(),
          baseline: { diffRuns: () => Effect.succeed(regressionDiff()) },
          artifacts: {
            writeJUnitAtomically: () => Effect.fail(new TestFailure({ message: 'rename failed' })),
          },
        },
      ),
    );

    expect(result).toMatchObject({ status: 'failed', exit_code: 4 });
    expect(result.events.filter(({ event }) => event === 'result')).toHaveLength(1);
    expect(result.events.at(-1)).toMatchObject({ event: 'result', data: { exit_code: 4 } });
    expect(persistence.finalizeRun).toHaveBeenCalledWith(RUN_ID, 'failed', result.summary);
    expect(parseWithSchema(evalEventStreamSchema, result.events).ok).toBe(true);
  });
  it('writes JUnit and the baseline diff when a case crashed, with the reason of each case', async () => {
    const writeJUnitAtomically = vi.fn(() => Effect.void);

    const result = await Effect.runPromise(
      executeResolvedEvalPlan(
        createPlan(['crashes', 'fails'], { baseline: true, junit: true }),
        {
          executeCase: (_runId, resolvedCase) =>
            Effect.succeed(
              resolvedCase.case_id === 'crashes'
                ? failedExecution(resolvedCase)
                : completedExecution(resolvedCase, [failingMetric()]),
            ),
        },
        createPersistence().adapter,
        {
          now: createClock(),
          baseline: { diffRuns: () => Effect.succeed(regressionDiff(['fails'])) },
          artifacts: { writeJUnitAtomically },
        },
      ),
    );

    expect(result).toMatchObject({
      exit_code: 4,
      final_result: {
        result: {
          error: {
            details: {
              baseline_comparison: {
                baseline_run_id: BASELINE_RUN_ID,
                counts: { regressed: 1 },
                newly_errored_count: 0,
                regressed_cases: [{ test_id: 'refund', case_id: 'fails' }],
              },
            },
          },
        },
      },
    });
    expect(writeJUnitAtomically).toHaveBeenCalledWith('artifacts/results.xml', result.junit);
    expect(result.junit?.contents).toContain('<error message="network: crashes invocation_error">');
    expect(result.junit?.contents).toContain(
      '<failure message="correct failed: expected mismatch">',
    );
  });
  it.each([
    {
      ending: 'timed out',
      cancel: false,
      message:
        'The run reached its 1ms limit with 0 of 2 cases done. Pass a longer --timeout, or remove defaults.eval_timeout_ms from the project or test.',
    },
    { ending: 'cancelled', cancel: true, message: 'Eval run was cancelled.' },
  ])(
    'reports every case of a $ending run in JUnit and puts a failed write after that error',
    async ({ cancel, message }) => {
      const controller = new AbortController();

      const writeJUnitAtomically = vi.fn<EvalArtifactWriter['writeJUnitAtomically']>(() =>
        Effect.fail(new TestFailure({ message: 'rename failed' })),
      );

      const result = await Effect.runPromise(
        executeResolvedEvalPlan(
          createPlan(['active', 'queued'], {
            junit: true,
            concurrency: 1,
            timeoutMs: cancel ? 60_000 : 1,
          }),
          {
            executeCase: (...input) => {
              if (cancel) controller.abort();

              return waitForAbort(...input);
            },
          },
          createPersistence().adapter,
          { now: createClock(), signal: controller.signal, artifacts: { writeJUnitAtomically } },
        ),
      );

      expect(writeJUnitAtomically.mock.calls[0]?.[1].contents).toContain('tests="2"');
      expect(result.junit).toBeUndefined();
      expect(result.final_result.result).toMatchObject({
        error: { message: `${message} JUnit publication failed.` },
      });
    },
  );
});
