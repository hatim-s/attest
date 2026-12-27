import type { RunHistoryNotice } from './reconcile-interrupted-runs.js';
import * as Effect from 'effect/Effect';

import { parseWithSchemaSync, runComparisonSchema, type RunComparison } from '@tasdiq/contracts';
import { diffRuns, type RunDiff } from '@tasdiq/core';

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

/** Projects the store's comparison onto the field names every command uses. */
const toRunComparison = ({ summary, transitions }: RunDiff): RunComparison => ({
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
  cases: transitions.map((transition) => ({
    test_id: transition.suiteName,
    case_id: transition.caseId,
    kind: transition.kind,
    flakiness: transition.flakiness,
    baseline_verdict: transition.baseVerdict,
    candidate_verdict: transition.candidateVerdict,
    metrics: transition.metricDeltas.map((metric) => ({
      metric_id: metric.metricName,
      turn_id: metric.turnId,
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

      return toRunComparison(yield* diffRuns(store, base.id, candidate.id));
    }),
  );

  if (diff === undefined) return yield* missingRun(options.baseRunId, '<baseline-run-id>');

  return parseWithSchemaSync(runComparisonSchema, diff);
});

export { compareLocalRuns, type CompareLocalRunsOptions };
