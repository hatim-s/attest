import type { evaluatePassGates } from '../pass-gates.js';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import { observe, ordinaryError } from '../lifecycle.js';
import {
  CLI_EVENT_SCHEMA_ID,
  CLI_RESULT_SCHEMA_ID,
  isPermanentInvocationError,
  type BaselineComparison,
  type EvalEvent,
  type EvalFinalResultData,
  type EvalRun,
  type EvalRunSummary,
  type FailingCaseList,
  type SampledCaseList,
  type SelectionResult,
} from '@attest/contracts';

import { toSampledCaseList } from '@attest/core';

import { summarizeEvalCases, toSelectionResult } from '../normalization.js';
import type { RunFailure } from './run-failures.js';
import type {
  EvalExecutionResult,
  EvalRunStatus,
  EvalTerminalFailureFactory,
  ExecuteEvalOptions,
  NormalizedEvalCaseResult,
} from '../types.js';

/** Builds the shared failure envelope without leaking raw adapter evidence. */
const defaultTerminalFailure: EvalTerminalFailureFactory = (
  code,
  message,
  details,
  { retryable = true } = {},
) => ({
  exit_code: code === 'cancelled' ? 130 : 4,
  result: {
    schema: CLI_RESULT_SCHEMA_ID,
    ok: false,
    command: 'eval.run',
    error: { code, message, retryable, details },
  },
});

/** What every terminal envelope of one executed run reads. */
type RunResultFacts = {
  run: Readonly<EvalRun>;
  summary: EvalRunSummary;
  cases: readonly NormalizedEvalCaseResult[];
  failingCases: FailingCaseList;
  /** Where the JUnit file is, when this run wrote one. */
  junitPath: string | undefined;
  grading: ReturnType<typeof evaluatePassGates>;
  /** Absent without a baseline, and when the diff could not be made. */
  comparison: { baseline_comparison: BaselineComparison } | undefined;
  warnings?: readonly { code: string; message: string }[];
  terminalFailure: EvalTerminalFailureFactory;
};

/** Names the cases a sample picked, because its seed alone does not say which ones ran. */
const sampledCasesOf = ({ snapshot }: Readonly<EvalRun>): SampledCaseList | undefined =>
  snapshot.selection?.sample === undefined ? undefined : toSampledCaseList(snapshot.selected_cases);

/** Builds the completed pass/fail envelope shared by JSON and the final JSONL event. */
const completedResult = ({
  run,
  summary,
  failingCases,
  junitPath,
  comparison,
  grading,
  warnings = [],
}: RunResultFacts): EvalFinalResultData => {
  const { verdict, passGates } = grading;

  const sharedResult = {
    schema: CLI_RESULT_SCHEMA_ID,
    ok: true as const,
    command: 'eval.run' as const,
    project_hash_before: run.snapshot.project_hash,
    project_hash_after: run.snapshot.project_hash,
    warnings,
  };

  let additions: { selection?: SelectionResult } & Pick<
    EvalRun['effective_command']['resolved'],
    'baseline_run_id'
  > = {};

  const payload = {
    agent_ids: run.effective_command.resolved.agent_ids,
    pass_gates: passGates.length === 0 ? undefined : passGates,
    run_id: run.run_id,
    snapshot_hash: run.snapshot_hash,
    status: 'completed' as const,
    summary,
    ...comparison,
    ...(junitPath === undefined ? undefined : { junit_path: junitPath }),
    ...sampledCasesOf(run),
  };

  if (run.snapshot.selection !== undefined)
    additions = { ...additions, selection: toSelectionResult(run.snapshot.selection) };

  if (run.effective_command.resolved.baseline_run_id !== undefined)
    additions = { ...additions, baseline_run_id: run.effective_command.resolved.baseline_run_id };

  const passResult = { ...payload, ...additions, verdict: 'pass' as const };

  const hasFailingCases =
    failingCases.failing_cases.length + failingCases.omitted_failing_cases > 0;

  return verdict === 'pass'
    ? {
        exit_code: 0,
        result: {
          ...sharedResult,
          result: hasFailingCases ? { ...passResult, ...failingCases } : passResult,
        },
      }
    : {
        exit_code: 1,
        result: {
          ...sharedResult,
          result: { ...payload, ...additions, ...failingCases, verdict: 'fail' },
        },
      };
};

type RunOutcome = {
  status: EvalRunStatus;
  expiredLimitMs?: number;
  failures: readonly RunFailure[];
  finishedCases: number;
};

/** Reports the elapsed limit and how to change the option that supplied it. */
const deadlineMessage = (run: Readonly<EvalRun>, limit: number, finishedCases: number): string => {
  const { request } = run.effective_command;
  const duration = limit % 1_000 === 0 ? `${limit / 1_000}s` : `${limit}ms`;

  const guidance =
    request.timeout_ms === undefined
      ? 'Pass a longer --timeout, or remove defaults.eval_timeout_ms from the project or test.'
      : 'Pass a longer --timeout, or leave it out.';

  return `The run reached its ${duration} limit with ${finishedCases} of ${run.snapshot.selected_cases.length} cases done. ${guidance}`;
};

/**
 * Says what failed from counts and fixed step text, so no raw error message reaches the output. The
 * run's own failure comes first, so a later one, such as the JUnit file, cannot hide it.
 */
const failureMessage = (
  { error_cases, total_cases }: EvalRunSummary,
  { status, expiredLimitMs, failures, finishedCases }: RunOutcome,
  run: Readonly<EvalRun>,
): string => {
  const errored = error_cases === 0 ? [] : [`${error_cases} of ${total_cases} cases errored.`];

  const own =
    status === 'cancelled'
      ? ['Eval run was cancelled.']
      : expiredLimitMs !== undefined
        ? [deadlineMessage(run, expiredLimitMs, finishedCases)]
        : errored;

  const messages = failures.flatMap(({ code, message }) =>
    code === 'case_evidence' ? [] : [message],
  );

  return [...own, ...new Set(messages)].join(' ') || 'Eval run failed.';
};

/**
 * Reports whether the same run would end the same way: nothing but its cases failed, and no errored
 * case could pass on a second try.
 */
const isPermanentFailure = (
  cases: readonly NormalizedEvalCaseResult[],
  { status, expiredLimitMs, failures }: RunOutcome,
): boolean => {
  const errored = cases.filter(({ verdict }) => verdict === 'error');

  return (
    status === 'failed' &&
    expiredLimitMs === undefined &&
    failures.length === 0 &&
    errored.length > 0 &&
    errored.every(
      ({ error_code, metric_results }) =>
        (error_code !== undefined && isPermanentInvocationError(error_code)) ||
        metric_results.some(
          (metric) => metric.status === 'error' && metric.error.kind === 'missing_credentials',
        ),
    )
  );
};

/** Picks the terminal result envelope for a finished run. */
const terminalResultFor = (facts: RunResultFacts, outcome: RunOutcome): EvalFinalResultData => {
  const { status } = outcome;

  const warnings = outcome.failures.flatMap(({ code, message }) =>
    code === 'cleanup_warning' ? [{ code, message }] : [],
  );

  if (status === 'completed') return completedResult({ ...facts, warnings });

  const { run, summary, cases, failingCases, comparison, junitPath, terminalFailure } = facts;

  const gateResults =
    facts.grading.passGates.length === 0 ? {} : { pass_gates: facts.grading.passGates };

  const details = {
    ...gateResults,
    run_id: run.run_id,
    status,
    summary,
    ...comparison,
    ...(junitPath === undefined ? undefined : { junit_path: junitPath }),
    ...sampledCasesOf(run),
    ...failingCases,
  };

  const outputFailure = outcome.failures.find(({ code }) => code === 'output_write_failed');

  if (
    status === 'failed' &&
    outputFailure !== undefined &&
    outcome.expiredLimitMs === undefined &&
    summary.error_cases === 0 &&
    outcome.failures.every(({ code }) => code !== 'run_failed')
  )
    return terminalFailure('output_write_failed', outputFailure.message, details);

  return terminalFailure(
    status === 'cancelled' ? 'cancelled' : 'run_failed',
    failureMessage(summary, outcome, run),
    details,
    isPermanentFailure(cases, outcome) ? { retryable: false } : undefined,
  );
};

/** Emits a smaller envelope when the full details cannot fit a terminal event. */
const compactTerminalResult = (
  data: EvalFinalResultData,
  { run, summary, failingCases }: RunResultFacts,
  status: EvalRunStatus,
): EvalFinalResultData => {
  const message = `Some terminal details were omitted. Run attest show run ${run.run_id} to inspect the saved result.`;

  const details = {
    run_id: run.run_id,
    summary,
    failing_cases: [],
    omitted_failing_cases: failingCases.failing_cases.length + failingCases.omitted_failing_cases,
  };

  const warnings = [{ code: 'terminal_details_omitted', message }];
  const payload = { ...details, status: 'completed' as const, snapshot_hash: run.snapshot_hash };

  if (data.exit_code === 0)
    return {
      exit_code: 0,
      result: { ...data.result, warnings, result: { ...payload, verdict: 'pass' } },
    };

  if (data.exit_code === 1)
    return {
      exit_code: 1,
      result: { ...data.result, warnings, result: { ...payload, verdict: 'fail' } },
    };

  return {
    exit_code: data.exit_code,
    result: {
      ...data.result,
      error: {
        ...data.result.error,
        message: `${data.result.error.message.slice(0, 1024)} ${message}`,
        details: { ...details, status },
      },
    },
  };
};

/** Creates a contract-shaped result-only response for failures before orchestration starts. */
const preOrchestrationFailure = <Payload>(
  run: Readonly<EvalRun>,
  failure: {
    time: string;
    status: 'cancelled' | 'failed';
    finalResult: EvalFinalResultData;
    onEvent: ExecuteEvalOptions['onEvent'];
  },
): Effect.Effect<EvalExecutionResult<Payload>, Error> =>
  Effect.gen(function* () {
    const event: EvalEvent = {
      schema: CLI_EVENT_SCHEMA_ID,
      sequence: 0,
      time: failure.time,
      event: 'result',
      data: failure.finalResult,
    };

    const delivery = yield* observe(() => failure.onEvent?.(event) ?? Effect.void);

    if (Exit.isFailure(delivery) && ordinaryError(delivery.cause) === undefined)
      return yield* Effect.failCause(delivery.cause);

    return {
      run,
      status: failure.status,
      exit_code: failure.finalResult.exit_code,
      summary: summarizeEvalCases([]),
      cases: [],
      events: [event],
      final_result: failure.finalResult,
      can_release_cancellation_ownership: true,
    };
  });

export {
  defaultTerminalFailure,
  preOrchestrationFailure,
  terminalResultFor,
  compactTerminalResult,
  type RunResultFacts,
};
