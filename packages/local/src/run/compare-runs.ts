import * as Effect from 'effect/Effect';

import { parseWithSchemaSync, runComparisonSchema, type RunComparison } from '@attest/contracts';
import { diffRuns, type RunDiff, type RunStore } from '@attest/core';

import {
  withProjectRunStore,
  type RunStoreLocation,
} from '../commands/run-store/project-run-store.js';
import { missingRun, resolveRunId } from '../commands/run-store/resolve-run-id.js';
import { withRunNotFound } from '../commands/run-store/run-not-found.js';

type CompareLocalRunsOptions = RunStoreLocation & {
  baseRunId: string;
  candidateRunId: string;
};

/** Resolves one side of the comparison, so a missing run names the id that was asked for. */
const findRunId = (store: RunStore, requested: string) =>
  withRunNotFound(
    () =>
      resolveRunId(store, requested).pipe(
        Effect.flatMap((id) => store.getRun(id)),
        Effect.map(({ id }) => id),
      ),
    () => missingRun(requested),
  );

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
      name: metric.metricName,
      baseline_score: metric.baseScore,
      candidate_score: metric.candidateScore,
      delta: metric.delta,
      pass_transition: metric.passTransition,
    })),
  })),
});

/** Compares a consistent store snapshot without creating or migrating the source database. */
const compareLocalRuns = Effect.fn('compareLocalRuns')(function* (
  options: CompareLocalRunsOptions,
) {
  const diff = yield* withRunNotFound(
    () =>
      withProjectRunStore(options, (store) =>
        Effect.gen(function* () {
          const baseRunId = yield* findRunId(store, options.baseRunId);
          const candidateRunId = yield* findRunId(store, options.candidateRunId);

          return yield* diffRuns(store, baseRunId, candidateRunId);
        }),
      ),
    () => missingRun(options.baseRunId),
  );

  if (diff === undefined) return yield* missingRun(options.baseRunId);

  return parseWithSchemaSync(runComparisonSchema, toRunComparison(diff));
});

export { compareLocalRuns, type CompareLocalRunsOptions };
