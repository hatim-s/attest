import * as Schema from 'effect/Schema';

import { nonnegativeIntegerSchema, timestampSchema } from '../schema/scalars.js';
import { caseResultSchema } from './case-result.js';
import { evalPassGateResultSchema, evalRunSummarySchema } from './event.js';
import { storyTurnReceiptsSchema } from './execution.js';
import { selectionResultSchema } from './selection.js';

/** Why a run failed before it could finish its cases. */
const runFailureReasonSchema = Schema.Union([
  Schema.Struct({ code: Schema.Literal('interrupted') }),
  Schema.Struct({ code: Schema.Literal('hook_failed'), message: Schema.NonEmptyString }),
]);

const storedRunFields = {
  run_id: Schema.NonEmptyString,
  status: Schema.Literals(['running', 'completed', 'failed', 'cancelled']),
  // Absent unless something other than its cases ended the run.
  reason: Schema.optional(runFailureReasonSchema),
  created_at: timestampSchema,
  // Absent while the run is still going.
  finished_at: Schema.optional(timestampSchema),
  snapshot_hash: Schema.NonEmptyString,
  git_sha: Schema.optional(Schema.String),
  git_branch: Schema.optional(Schema.String),
  agent_ids: Schema.optional(Schema.Array(Schema.NonEmptyString)),
  // The tests the run selected. Absent for a probe that `agent test --record` stored.
  test_ids: Schema.optional(Schema.Array(Schema.NonEmptyString)),
  // Present when the run graded only the first turn of each story.
  first_turn_only: Schema.optional(Schema.Literal(true)),
  summary: Schema.optional(evalRunSummarySchema),
};

/** One stored run as `tasdiq list runs` lists it. */
const storedRunSchema = Schema.Struct(storedRunFields);

/** Which cases of a run to list; `failing` means every case that did not pass. */
const caseFilterSchema = Schema.Literals(['all', 'failing']);

/** One stored run with a bounded list of its cases, as `tasdiq show run` prints it. */
const runDetailSchema = Schema.Struct({
  ...storedRunFields,
  /** The filters and the sample with its seed, which repeat the run. Absent when it ran every case. */
  selection: Schema.optional(selectionResultSchema),
  pass_gates: Schema.optional(Schema.Array(evalPassGateResultSchema)),
  case_filter: caseFilterSchema,
  cases: Schema.Array(caseResultSchema),
  /** Matching cases left out of `cases`. */
  omitted_cases: nonnegativeIntegerSchema,
  // Absent when no case of the run is a story.
  stories: Schema.optional(
    Schema.Array(
      Schema.Struct({
        test_id: Schema.NonEmptyString,
        case_id: Schema.NonEmptyString,
        turn_receipts: storyTurnReceiptsSchema,
      }),
    ),
  ),
});

type RunFailureReason = typeof runFailureReasonSchema.Type;

type CaseFilter = typeof caseFilterSchema.Type;

type RunDetail = typeof runDetailSchema.Type;

type StoredRun = typeof storedRunSchema.Type;

export {
  runDetailSchema,
  runFailureReasonSchema,
  storedRunSchema,
  type CaseFilter,
  type RunDetail,
  type RunFailureReason,
  type StoredRun,
};
