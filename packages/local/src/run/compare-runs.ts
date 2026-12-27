import type { RunHistoryNotice } from './reconcile-interrupted-runs.js';
import * as Effect from 'effect/Effect';

import {
  parseWithSchema,
  parseWithSchemaSync,
  resourceIdSchema,
  runComparisonSchema,
  type RunComparison,
} from '@attest/contracts';
import {
  createMetricNamer,
  diffRuns,
  type MetricName,
  type RunDiff,
  type RunStore,
} from '@attest/core';

import {
  withProjectRunStore,
  type RunStoreLocation,
} from '../commands/run-store/project-run-store.js';
import { missingRun, resolveRun } from '../commands/run-store/resolve-run.js';

type CompareLocalRunsOptions = RunStoreLocation & {
  onRepair?: RunHistoryNotice;
  baseRunId: string;
  candidateRunId: string;
};

type Transition = RunDiff['transitions'][number];

/**
 * Reads the names of a case's metrics. A comparison holds only what the store lists for every case,
 * so a story, whose metric names are not plain ids, needs its stored turns.
 */
const readMetricNamer = Effect.fn('readMetricNamer')(function* (
  store: RunStore,
  { summary }: RunDiff,
  { baseVerdict, candidateVerdict, caseId, metricDeltas, suiteName }: Transition,
) {
  if (metricDeltas.every(({ metricName }) => parseWithSchema(resourceIdSchema, metricName).ok))
    return createMetricNamer(undefined);

  const readTurns = (runId: string) =>
    Effect.map(
      store.getCase(runId, suiteName, caseId),
      ({ diagnostics }) => diagnostics.storyTurns,
    );

  const candidate =
    candidateVerdict === undefined ? undefined : yield* readTurns(summary.candidateRunId);

  const baseline = baseVerdict === undefined ? undefined : yield* readTurns(summary.baseRunId);
  const nameInCandidate = createMetricNamer(candidate);
  const nameInBaseline = createMetricNamer(baseline);

  // A story that ended early in one run has its later turns only in the other.
  return (storedName: string): MetricName => {
    const name = nameInCandidate(storedName);

    return name.turn_id === undefined ? nameInBaseline(storedName) : name;
  };
});

/** Projects the store's comparison onto the field names every command uses. */
const toRunComparison = (
  { summary, transitions }: RunDiff,
  namers: readonly ((storedName: string) => MetricName)[],
): RunComparison => ({
  baseline_run_id: summary.baseRunId,
  candidate_run_id: summary.candidateRunId,
  baseline_snapshot_hash: summary.baseConfigHash,
  candidate_snapshot_hash: summary.candidateConfigHash,
  baseline_pass_rate: summary.basePassRate,
  candidate_pass_rate: summary.candidatePassRate,
  counts: summary.counts,
  flaky_suspect_count: summary.flakySuspectCount,
  coverage: summary.coverage && {
    shared_cases: summary.coverage.sharedCases,
    baseline_only_cases: summary.coverage.baseOnlyCases,
    candidate_only_cases: summary.coverage.candidateOnlyCases,
  },
  cases: transitions.map((transition, index) => ({
    test_id: transition.suiteName,
    case_id: transition.caseId,
    kind: transition.kind,
    flakiness: transition.flakiness,
    baseline_verdict: transition.baseVerdict,
    candidate_verdict: transition.candidateVerdict,
    metrics: transition.metricDeltas.map((metric) => ({
      ...(namers[index]?.(metric.metricName) ?? { metric_id: metric.metricName }),
      baseline_score: metric.baseScore,
      candidate_score: metric.candidateScore,
      delta: metric.delta,
      pass_transition: metric.passTransition,
    })),
  })),
});

/** Compares a consistent store snapshot after repairing interrupted run ownership. */
const compareLocalRuns = Effect.fn('compareLocalRuns')(function* (
  options: CompareLocalRunsOptions,
) {
  const diff = yield* withProjectRunStore(options, (store) =>
    Effect.gen(function* () {
      const base = yield* resolveRun(store, options.baseRunId, '<baseline-run-id>');
      const candidate = yield* resolveRun(store, options.candidateRunId, '<candidate-run-id>');

      const runDiff = yield* diffRuns(store, base.id, candidate.id);

      const namers = yield* Effect.forEach(runDiff.transitions, (transition) =>
        readMetricNamer(store, runDiff, transition),
      );

      return toRunComparison(runDiff, namers);
    }),
  );

  if (diff === undefined) return yield* missingRun(options.baseRunId, '<baseline-run-id>');

  return parseWithSchemaSync(runComparisonSchema, diff);
});

export { compareLocalRuns, type CompareLocalRunsOptions };
