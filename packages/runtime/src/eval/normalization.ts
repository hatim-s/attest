import {
  isAgentErrorResponse,
  type CaseSelectionSummary,
  type EvalRunSummary,
  type FailingCaseList,
  type SelectionResult,
} from '@attest/contracts';
import {
  caseInputExcerpt,
  caseReason,
  computeCaseVerdict,
  summarizeVerdicts,
  toFailingCaseList,
  toMetricOutcomes,
  type CaseVerdict,
  type StoredMetricEvaluation,
} from '@attest/core';

import { toStoredCaseExecution } from './store-recording.js';
import type {
  CaseExecution,
  EvalCaseInfrastructureFailure,
  NormalizedEvalCaseResult,
  ResolvedEvalCase,
} from './types.js';

/** Reads the verdict evidence from a live execution and applies core's rule. */
const classifyCaseVerdict = (
  execution: CaseExecution,
  metrics: readonly StoredMetricEvaluation[],
): CaseVerdict =>
  computeCaseVerdict(
    {
      outcome: execution.outcome,
      expectedMetrics: execution.expectedMetrics,
      lifecycleFailed: execution.diagnostics.lifecycleError !== undefined,
      agentErrored: execution.outcome === 'completed' && isAgentErrorResponse(execution.response),
    },
    metrics,
  );

/** Builds one completion-order record while retaining the resolver's configured identity. */
const normalizeCaseResult = (
  resolvedCase: ResolvedEvalCase,
  execution: CaseExecution,
  metrics: readonly StoredMetricEvaluation[],
  completionIndex: number,
): NormalizedEvalCaseResult => {
  const verdict = classifyCaseVerdict(execution, metrics);
  // The stored projection keeps a live result the same as the one read back later.
  const stored = toStoredCaseExecution(execution);

  return {
    test_id: resolvedCase.test_id,
    case_id: resolvedCase.case_id,
    configured_index: resolvedCase.configured_index,
    completion_index: completionIndex,
    outcome: execution.outcome,
    verdict,
    error_code: execution.outcome === 'completed' ? undefined : execution.invocationError.code,
    started_at: execution.startedAt,
    duration_ms: execution.durationMs,
    metric_results: metrics,
    metrics: toMetricOutcomes(metrics, stored.diagnostics.storyTurns),
    input_excerpt: caseInputExcerpt(stored),
    reason: verdict === 'pass' ? undefined : caseReason({ ...stored, metrics: [...metrics] }),
  };
};

/** Builds the record for a case whose runner failed, so it still counts as an error verdict. */
const normalizeInfrastructureFailure = (
  resolvedCase: ResolvedEvalCase,
  failure: {
    completionIndex: number;
    startedAt: string;
    error: EvalCaseInfrastructureFailure;
  },
): NormalizedEvalCaseResult => {
  const outcome = failure.error.code === 'cancelled' ? 'cancelled' : 'invocation_error';

  return {
    test_id: resolvedCase.test_id,
    case_id: resolvedCase.case_id,
    configured_index: resolvedCase.configured_index,
    completion_index: failure.completionIndex,
    outcome,
    verdict: 'error',
    error_code: failure.error.code,
    started_at: failure.startedAt,
    duration_ms: 0,
    metric_results: [],
    metrics: [],
    reason: caseReason({
      outcome,
      errorCode: failure.error.code,
      errorMessage: failure.error.public_message,
      diagnostics: {},
      expectedMetrics: [],
      metrics: [],
    }),
  };
};

/** Lists the cases of a live run that did not pass. */
const failingCasesOf = (cases: readonly NormalizedEvalCaseResult[]): FailingCaseList =>
  toFailingCaseList(cases);

/** Prints a recorded selection with the names CLI results use. The stored record keeps its own. */
const toSelectionResult = ({
  total_cases,
  ...selection
}: CaseSelectionSummary): SelectionResult => ({ available_cases: total_cases, ...selection });

/** Projects core's run totals onto the snake_case event summary. */
const summarizeEvalCases = (
  cases: readonly Pick<NormalizedEvalCaseResult, 'verdict' | 'metric_results'>[],
): EvalRunSummary => {
  const summary = summarizeVerdicts(
    cases.map(({ verdict, metric_results }) => ({ verdict, metrics: metric_results })),
  );

  return {
    total_cases: summary.totalCases,
    passed_cases: summary.passedCases,
    failed_cases: summary.failedCases,
    error_cases: summary.errorCases,
    metric_error_count: summary.metricErrorCount,
  };
};

export {
  classifyCaseVerdict,
  failingCasesOf,
  normalizeCaseResult,
  normalizeInfrastructureFailure,
  summarizeEvalCases,
  toSelectionResult,
};
