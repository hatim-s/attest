import { isAgentErrorResponse } from '@attest/contracts';
import { createMetricNamer } from './metric-names.js';

import type {
  CaseRecord,
  CaseSummary,
  CaseVerdict,
  DiffCase,
  RunSummary,
  StoredMetricEvaluation,
} from './types.js';

/**
 * The case facts a verdict reads. Hosts derive the two flags from whatever they hold, a live
 * execution, a stored record or a SQL row, so every host applies one rule.
 */
type CaseVerdictEvidence = Pick<CaseRecord, 'outcome' | 'expectedMetrics'> & {
  /** A lifecycle hook or sandbox step failed around the agent call. */
  lifecycleFailed: boolean;
  /** The agent answered with an error envelope instead of an output. */
  agentErrored: boolean;
};

/** The metric facts a verdict reads, keeping `pass` tied to an evaluated status. */
type MetricVerdictEvidence =
  | Pick<Extract<StoredMetricEvaluation, { status: 'evaluated' }>, 'metricName' | 'status' | 'pass'>
  | Pick<Extract<StoredMetricEvaluation, { status: 'error' }>, 'metricName' | 'status'>;

/**
 * Separates a failing metric from missing evidence. Infrastructure or lifecycle failure, a repeated metric name, or an expected metric that never evaluated makes the
 * case an error; otherwise any failed expected metric fails it.
 */
const computeCaseVerdict = (
  evidence: CaseVerdictEvidence,
  metrics: readonly MetricVerdictEvidence[],
): CaseVerdict => {
  if (evidence.outcome !== 'completed' || evidence.lifecycleFailed) {
    return 'error';
  }

  if (evidence.agentErrored) return 'fail';

  const metricsByName = new Map<string, MetricVerdictEvidence>();

  for (const metric of metrics) {
    if (metricsByName.has(metric.metricName)) return 'error';
    metricsByName.set(metric.metricName, metric);
  }

  let failed = false;

  for (const metricName of evidence.expectedMetrics) {
    const metric = metricsByName.get(metricName);

    if (metric?.status !== 'evaluated') return 'error';
    failed ||= !metric.pass;
  }

  return failed ? 'fail' : 'pass';
};

/** Counts failures of metrics that had agent output to evaluate. */
const isMetricError = (metric: StoredMetricEvaluation): boolean =>
  metric.status === 'error' && metric.error.kind !== 'skipped_no_output';

/** Totals verdicts and executed metric errors for live and stored runs. */
const summarizeVerdicts = (
  cases: readonly {
    verdict: CaseVerdict;
    metrics: readonly StoredMetricEvaluation[];
  }[],
): RunSummary => ({
  totalCases: cases.length,
  passedCases: cases.filter(({ verdict }) => verdict === 'pass').length,
  failedCases: cases.filter(({ verdict }) => verdict === 'fail').length,
  errorCases: cases.filter(({ verdict }) => verdict === 'error').length,
  metricErrorCount: cases.flatMap(({ metrics }) => metrics).filter(isMetricError).length,
});

/** Applies the verdict rule to a stored case, which carries its own evidence. */
const caseRecordVerdict = (record: CaseRecord): CaseVerdict =>
  record.verdict ??
  computeCaseVerdict(
    {
      outcome: record.outcome,
      expectedMetrics: record.expectedMetrics,
      lifecycleFailed: record.diagnostics.lifecycleError !== undefined,
      agentErrored: record.outcome === 'completed' && isAgentErrorResponse(record.response),
    },
    record.metrics,
  );

/** Resolves each metric against the turns of the case it came from, in stored order. */
const projectDiffMetrics = (
  metrics: DiffCase['metrics'],
  turns: CaseRecord['diagnostics']['storyTurns'],
): DiffCase['metrics'] => {
  if (turns === undefined) return metrics;
  const nameMetric = createMetricNamer(turns);

  // The stored name starts with the turn's position, so turn 10 must not come before turn 2.
  return metrics
    .toSorted(
      (left, right) =>
        Number.parseInt(left.metricName, 10) - Number.parseInt(right.metricName, 10) ||
        Number(left.metricName > right.metricName) - Number(left.metricName < right.metricName),
    )
    .map((metric) => {
      const { metric_id, turn_id } = nameMetric(metric.metricName);
      const named = { ...metric, metricName: metric_id };

      return turn_id === undefined ? named : { ...named, turnId: turn_id };
    });
};

/**
 * Projects a full stored case into what a comparison reads. This is the reference for every
 * narrower RunSource.listDiffCases, and the implementation for hosts that already hold records.
 */
const toDiffCase = (record: CaseRecord): DiffCase => ({
  suiteName: record.suiteName,
  caseId: record.caseId,
  inputHash: record.inputHash,
  verdict: caseRecordVerdict(record),
  metrics: projectDiffMetrics(
    record.metrics.map((metric) =>
      metric.status === 'evaluated'
        ? {
            metricName: metric.metricName,
            status: metric.status,
            score: metric.score,
            pass: metric.pass,
          }
        : { metricName: metric.metricName, status: metric.status },
    ),
    record.diagnostics.storyTurns,
  ),
});

/** Averages evaluated scores; errored metrics have no score and are left out. */
const averageMetricScore = (metrics: readonly StoredMetricEvaluation[]): number | undefined => {
  const scores = metrics.flatMap((metric) => (metric.status === 'evaluated' ? [metric.score] : []));

  if (scores.length === 0) return undefined;

  return scores.reduce((total, score) => total + score, 0) / scores.length;
};

/** Projects one full stored case into the blob-free list and report shape. */
const summarizeCaseRecord = (record: CaseRecord): CaseSummary => {
  const score = averageMetricScore(record.metrics);

  let summary: CaseSummary = {
    caseId: record.caseId,
    suiteName: record.suiteName,
    outcome: record.outcome,
    verdict: caseRecordVerdict(record),
    startedAt: record.startedAt,
    durationMs: record.durationMs,
    metricCounts: {
      expected: record.expectedMetrics.length,
      evaluated: record.metrics.filter(({ status }) => status === 'evaluated').length,
      passed: record.metrics.filter((metric) => metric.status === 'evaluated' && metric.pass)
        .length,
      errors: record.metrics.filter(isMetricError).length,
    },
  };

  if (score !== undefined) summary = { ...summary, score };

  return summary;
};

export {
  caseRecordVerdict,
  computeCaseVerdict,
  isMetricError,
  projectDiffMetrics,
  summarizeCaseRecord,
  summarizeVerdicts,
  toDiffCase,
  type CaseVerdictEvidence,
  type MetricVerdictEvidence,
};
