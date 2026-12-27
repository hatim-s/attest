import * as Effect from 'effect/Effect';
import { parseWithSchemaSync, isString } from '@attest/contracts';
import type { CaseExecution } from '../../types.js';
import { readFileSync } from 'node:fs';
import { evalRunSchema, type EvalRun } from '@attest/contracts';
import type { RunDiff, StoredMetricEvaluation } from '@attest/core';
import { AgentInvocationError, type InvocationErrorCode } from '@attest/executor';
import { vi } from 'vitest';
import type {
  EvalCaseRunner,
  EvalCaseRunnerResult,
  EvalPersistenceAdapter,
  ResolvedEvalCase,
  ResolvedEvalPlan,
} from '../../types.js';
import { toTestFailure } from '../../../_tests_/support/test-failure.js';

const RUN_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';

const BASELINE_RUN_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAA';

const baseRun = parseWithSchemaSync(
  evalRunSchema,
  JSON.parse(readFileSync(new URL('../fixtures/eval-run.json', import.meta.url), 'utf8')),
);

type CaseSpec = {
  caseId: string;
  testId?: string;
  testConcurrency?: number;
};

type PlanOptions = {
  baseline?: boolean;
  junit?: boolean;
  concurrency?: number;
  testConcurrency?: number;
  timeoutMs?: number;
  workers?: number;
};

/** Builds a contract-valid run over the given cases, defaulting every case to the `refund` test. */
const createPlan = (
  cases: readonly (string | CaseSpec)[],
  options: PlanOptions = {},
): ResolvedEvalPlan<string> => {
  const specs = cases.map((spec) => (isString(spec) ? { caseId: spec } : spec));

  const selectedCases = specs.map((spec, configuredIndex) => ({
    configured_index: configuredIndex,
    test_id: spec.testId ?? 'refund',
    case_id: spec.caseId,
    source: { kind: 'direct' as const },
  }));

  const concurrency = options.concurrency ?? 2;
  const baselineRunId = options.baseline === true ? BASELINE_RUN_ID : undefined;
  const junitPath = options.junit === true ? 'artifacts/results.xml' : undefined;

  let run: EvalRun = {
    ...structuredClone(baseRun),
    snapshot: {
      ...structuredClone(baseRun.snapshot),
      selected_test_ids: [...new Set(selectedCases.map(({ test_id }) => test_id))],
      selected_cases: selectedCases,
    },
  };

  run = {
    ...run,
    effective_command: {
      ...run.effective_command,
      resolved: {
        concurrency,
        timeout_ms: options.timeoutMs,
        output: 'jsonl',
        watch: false,
        baseline_run_id: baselineRunId,
        junit_path: junitPath,
        execution:
          options.workers === undefined
            ? undefined
            : {
                workers: {
                  count: options.workers,
                  directory: '.attest/runs/{run_id}/workers/{worker_index}',
                },
              },
      },
    },
  };

  return {
    run,
    cases: selectedCases.map((selectedCase, index) => ({
      ...selectedCase,
      test_concurrency: specs[index]?.testConcurrency ?? options.testConcurrency,
      payload: selectedCase.case_id,
    })),
  };
};

/** Provides a monotonic injected ISO clock so event snapshots never depend on wall time. */
const createClock = (): (() => string) => {
  let milliseconds = 0;

  return () => new Date(Date.UTC(2026, 7, 8, 10, 0, 0, milliseconds++)).toISOString();
};

const caseRequest = (resolvedCase: ResolvedEvalCase<string>) => ({
  protocol: 'attest.agent-invocation' as const,
  run_id: RUN_ID,
  case_id: resolvedCase.case_id,
  input: { prompt: resolvedCase.payload },
});

/** A successful runner result carrying the given metric evidence. */
const completedExecution = (
  resolvedCase: ResolvedEvalCase<string>,
  metrics: readonly StoredMetricEvaluation[] = [],
): EvalCaseRunnerResult => ({
  execution: {
    caseId: resolvedCase.case_id,
    suiteName: resolvedCase.test_id,
    request: caseRequest(resolvedCase),
    caseDefinition: { id: resolvedCase.case_id, input: { prompt: resolvedCase.payload } },
    expectedMetrics: metrics.map(({ metricName }) => metricName),
    attempts: [
      {
        status: 'ok',
        raw: { protocol: 'attest.agent-invocation', output: resolvedCase.payload },
        diagnostics: {},
        durationMs: 5,
        warnings: [],
      },
    ],
    diagnostics: {},
    warnings: [],
    startedAt: '2026-08-08T10:00:00.000Z',
    durationMs: 10,
    outcome: 'completed',
    response: { protocol: 'attest.agent-invocation', output: resolvedCase.payload },
  } satisfies CaseExecution,
  metrics,
});

/** An invocation failure in a real runner result shape. */
const failedExecution = (
  resolvedCase: ResolvedEvalCase<string>,
  outcome: 'invocation_error' | 'timeout' | 'cancelled' = 'invocation_error',
  code: InvocationErrorCode = outcome === 'invocation_error' ? 'network' : outcome,
): EvalCaseRunnerResult => {
  const invocationError = new AgentInvocationError(code, `${resolvedCase.case_id} ${outcome}`);

  return {
    execution: {
      caseId: resolvedCase.case_id,
      suiteName: resolvedCase.test_id,
      request: caseRequest(resolvedCase),
      caseDefinition: { id: resolvedCase.case_id, input: { prompt: resolvedCase.payload } },
      expectedMetrics: [],
      attempts: [
        {
          status: 'invocation_error',
          error: invocationError,
          diagnostics: {},
          durationMs: 5,
          warnings: [],
        },
      ],
      diagnostics: {},
      warnings: [],
      startedAt: '2026-08-08T10:00:00.000Z',
      durationMs: 10,
      outcome,
      invocationError,
    },
    metrics: [],
  };
};

const passingMetric = (name = 'correct'): StoredMetricEvaluation => ({
  metricName: name,
  kind: 'assertion',
  status: 'evaluated',
  score: 1,
  pass: true,
  durationMs: 0,
});

const failingMetric = (name = 'correct'): StoredMetricEvaluation => ({
  metricName: name,
  kind: 'assertion',
  status: 'evaluated',
  score: 0,
  pass: false,
  rationale: 'expected mismatch',
  durationMs: 0,
});

const errorMetric = (name = 'correct'): StoredMetricEvaluation => ({
  metricName: name,
  kind: 'assertion',
  status: 'error',
  error: { kind: 'internal_error', message: 'metric adapter failed' },
  durationMs: 1,
});

/** Compares a run with the baseline, where each named case of the `refund` test passed before. */
const regressionDiff = (caseIds: readonly string[] = [], testId = 'refund'): RunDiff => ({
  summary: {
    baseRunId: BASELINE_RUN_ID,
    candidateRunId: RUN_ID,
    baseConfigHash: 'base',
    candidateConfigHash: 'candidate',
    counts: {
      added: 0,
      removed: 0,
      fixed: 0,
      regressed: caseIds.length,
      still_passing: 0,
      still_failing: 0,
    },
    flakySuspectCount: 0,
    basePassRate: 1,
    candidatePassRate: 0,
  },
  transitions: caseIds.map((caseId) => ({
    suiteName: testId,
    caseId,
    kind: 'regressed',
    baseVerdict: 'pass',
    candidateVerdict: 'fail',
    metricDeltas: [],
  })),
});

/** Captures persistence calls without binding the engine tests to SQLite. */
const createPersistence = () => {
  const createRun = vi
    .fn<EvalPersistenceAdapter<string>['createRun']>()
    .mockReturnValue(Effect.void);

  const recordCase = vi
    .fn<EvalPersistenceAdapter<string>['recordCase']>()
    .mockReturnValue(Effect.void);

  const finalizeRun = vi
    .fn<EvalPersistenceAdapter<string>['finalizeRun']>()
    .mockReturnValue(Effect.void);

  const adapter: EvalPersistenceAdapter<string> = { createRun, recordCase, finalizeRun };

  return { adapter, createRun, recordCase, finalizeRun };
};

/** A runner case that waits for its signal to abort, then reports a cancelled invocation. */
const waitForAbort: EvalCaseRunner<string>['executeCase'] = (_runId, resolvedCase, signal) =>
  Effect.gen(function* () {
    if (!signal.aborted) {
      yield* Effect.tryPromise({
        try: () =>
          new Promise<void>((resolve) =>
            signal.addEventListener('abort', () => resolve(), { once: true }),
          ),
        catch: toTestFailure,
      });
    }

    return failedExecution(resolvedCase, 'cancelled');
  });

export {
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
};
