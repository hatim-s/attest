import * as Schema from 'effect/Schema';

import { nonnegativeIntegerSchema } from '../schema/scalars.js';
import { metricNameFields } from './case-result.js';
import { caseVerdictSchema } from './execution.js';

const passRateSchema = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));

const caseChangeKindSchema = Schema.Literals([
  'added',
  'removed',
  'fixed',
  'regressed',
  'still_passing',
  'still_failing',
]);

/** How one metric moved between the two runs. A side without a score has none. */
const metricChangeSchema = Schema.Struct({
  ...metricNameFields,
  baseline_score: Schema.optional(Schema.Finite),
  candidate_score: Schema.optional(Schema.Finite),
  delta: Schema.optional(Schema.Finite),
  pass_transition: Schema.Literals(['unchanged', 'gained', 'lost']),
});

/** Two stored runs compared case by case, as `tasdiq diff` prints them. */
const runComparisonSchema = Schema.Struct({
  baseline_run_id: Schema.NonEmptyString,
  candidate_run_id: Schema.NonEmptyString,
  baseline_snapshot_hash: Schema.NonEmptyString,
  candidate_snapshot_hash: Schema.NonEmptyString,
  baseline_pass_rate: passRateSchema,
  candidate_pass_rate: passRateSchema,
  counts: Schema.Record(caseChangeKindSchema, nonnegativeIntegerSchema),
  flaky_suspect_count: nonnegativeIntegerSchema,
  // Present when a run covered only part of the project, so unmatched cases are not changes.
  coverage: Schema.optional(
    Schema.Struct({
      shared_cases: nonnegativeIntegerSchema,
      baseline_only_cases: nonnegativeIntegerSchema,
      candidate_only_cases: nonnegativeIntegerSchema,
    }),
  ),
  cases: Schema.Array(
    Schema.Struct({
      test_id: Schema.NonEmptyString,
      case_id: Schema.NonEmptyString,
      kind: caseChangeKindSchema,
      // The verdict flipped although the scores are the same.
      flakiness: Schema.optional(Schema.Literal('suspected')),
      baseline_verdict: Schema.optional(caseVerdictSchema),
      candidate_verdict: Schema.optional(caseVerdictSchema),
      metrics: Schema.Array(metricChangeSchema),
    }),
  ),
});

type RunComparison = typeof runComparisonSchema.Type;

export { runComparisonSchema, type RunComparison };
