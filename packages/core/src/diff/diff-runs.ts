import { readRecordedEvalRun } from '../store/internal/recorded-story.js';
import * as Effect from 'effect/Effect';
import { EVAL_RUN_SCHEMA_ID, type EvalRun } from '@attest/contracts';

import { canonicalStringify } from '../internal/canonical-json.js';
import { StoreError } from '../store/store-error.js';
import type { RunRecord, RunSource } from '../store/types.js';
import type { RunDiff } from './types.js';
import { classifyRuns } from './classify.js';

/** Selection scope of an eval run, used to decide whether unmatched cases are real changes. */
interface EvalScope {
  partial: boolean;
  tests: string[];
}

const isPartialSelection = (snapshot: EvalRun['snapshot']): boolean => {
  if (snapshot.selection === undefined) return false;

  return snapshot.selection.selected_cases < snapshot.selection.total_cases;
};

/**
 * Reads selection metadata from a stored eval run; non-eval runs have no scope. A config that does
 * not parse is corrupt, since treating it as a full selection would report skipped cases as removals.
 */
const evalScope = (run: RunRecord): EvalScope | undefined => {
  if (run.schemaId !== EVAL_RUN_SCHEMA_ID) return undefined;
  let snapshot: EvalRun['snapshot'];

  try {
    snapshot = readRecordedEvalRun(run.configJson).snapshot;
  } catch (error) {
    throw new StoreError('CORRUPT_DATA', `Run ${run.id} has an unreadable eval configuration.`, {
      cause: error,
    });
  }

  return {
    partial: isPartialSelection(snapshot),
    tests: snapshot.selected_test_ids.toSorted(),
  };
};

const hasSameTests = (base: EvalScope, candidate: EvalScope): boolean =>
  base.tests.length === candidate.tests.length &&
  base.tests.every((test, index) => test === candidate.tests[index]);

/** Reads the run first, so a missing run fails before its cases are listed. */
const loadSide = Effect.fn('diffRuns.loadSide')(function* (
  source: Pick<RunSource, 'getRun' | 'listDiffCases'>,
  runId: string,
) {
  const run = yield* source.getRun(runId);

  return { run, cases: yield* source.listDiffCases(runId) };
});

/**
 * Loads two runs and delegates their cases to the pure classifier. Runs over a partial or
 * different test selection compare only shared cases, so skipped cases never read as removals.
 */
const diffRuns = Effect.fn('diffRuns')(function* (
  source: Pick<RunSource, 'getRun' | 'listDiffCases'>,
  baseRunId: string,
  candidateRunId: string,
) {
  const [base, candidate] = yield* Effect.all(
    [loadSide(source, baseRunId), loadSide(source, candidateRunId)],
    { concurrency: 2 },
  );

  const baseScope = yield* Effect.try({
    try: () => evalScope(base.run),
    catch: (cause) =>
      cause instanceof StoreError
        ? cause
        : new StoreError('CORRUPT_DATA', 'Invalid eval configuration.', { cause }),
  });

  const candidateScope = yield* Effect.try({
    try: () => evalScope(candidate.run),
    catch: (cause) =>
      cause instanceof StoreError
        ? cause
        : new StoreError('CORRUPT_DATA', 'Invalid eval configuration.', { cause }),
  });

  const differentTests =
    baseScope !== undefined &&
    candidateScope !== undefined &&
    !hasSameTests(baseScope, candidateScope);

  return classifyRuns(base.cases, candidate.cases, {
    baseRunId,
    candidateRunId,
    baseConfigHash: base.run.configHash,
    candidateConfigHash: candidate.run.configHash,
    sharedOnly: baseScope?.partial === true || candidateScope?.partial === true || differentTests,
  });
});

/** Serializes a diff with recursively stable object-key ordering for byte-stable CLI output. */
const diffToJson = (diff: RunDiff): string => canonicalStringify(diff);

export { diffRuns, diffToJson };
