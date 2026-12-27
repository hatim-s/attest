import { testPassGateSchema } from '../project/resources/test.js';
import {
  evalConcurrencySchema,
  positiveIntegerSchema,
  nonnegativeIntegerSchema,
  timestampSchema,
} from '../schema/scalars.js';
import * as Schema from 'effect/Schema';

import { cliFailureResultSchema, cliSuccessResultSchema } from '../cli/protocol.js';
import {
  baselineComparisonSchema,
  caseReasonSchema,
  failingCaseListSchema,
  metricOutcomesSchema,
  sampledCaseFields,
} from './case-result.js';
import { caseOutcomeSchema, caseVerdictSchema, storyTurnReceiptsSchema } from './execution.js';
import { evalRunIdSchema } from './run.js';
import { selectionResultSchema } from './selection.js';
import { resourceIdSchema, sha256Schema } from '../project/shared.js';
import { CLI_EVENT_SCHEMA_ID } from '../schema/identifiers.js';

const evalRunSummarySchema = Schema.Struct({
  total_cases: nonnegativeIntegerSchema,
  passed_cases: nonnegativeIntegerSchema,
  failed_cases: nonnegativeIntegerSchema,
  error_cases: nonnegativeIntegerSchema,
  metric_error_count: nonnegativeIntegerSchema,
});

const evalPassGateResultSchema = Schema.Struct({
  test_id: resourceIdSchema,
  passed_cases: nonnegativeIntegerSchema,
  total_cases: nonnegativeIntegerSchema,
  recorded_cases: nonnegativeIntegerSchema,
  gate: testPassGateSchema,
  verdict: Schema.Literals(['pass', 'fail', 'not_evaluated']),
});

type EvalPassGateResult = typeof evalPassGateResultSchema.Type;

/**
 * What `error.details` holds when an executed run ends in a failure envelope. A failure before the
 * run starts has other details, or none.
 */
const evalRunFailureDetailsSchema = Schema.Struct({
  pass_gates: Schema.optional(Schema.Array(evalPassGateResultSchema)),
  run_id: evalRunIdSchema,
  status: Schema.Literals(['failed', 'cancelled']),
  summary: evalRunSummarySchema,
  baseline_comparison: Schema.optional(baselineComparisonSchema),
  /** Present when the run wrote the file before it failed. */
  junit_path: Schema.optional(Schema.NonEmptyString),
  ...sampledCaseFields,
  ...failingCaseListSchema.fields,
});

const evalEventBaseFields = {
  schema: Schema.Literal(CLI_EVENT_SCHEMA_ID),
  sequence: nonnegativeIntegerSchema,
  time: timestampSchema,
};

/** Gives each eval event the same CLI framing while retaining its event-specific payload. */
const evalEventVariant = <Event extends string, Data extends Schema.Constraint>(
  event: Event,
  data: Data,
) => Schema.Struct({ ...evalEventBaseFields, event: Schema.Literal(event), data });

const evalRunStartedEventSchema = evalEventVariant(
  'run_started',
  Schema.Struct({
    run_id: evalRunIdSchema,
    snapshot_hash: sha256Schema,
    selection: Schema.optional(selectionResultSchema),
    total_cases: nonnegativeIntegerSchema,
    concurrency: evalConcurrencySchema,
    timeout_ms: Schema.optional(positiveIntegerSchema),
  }),
);

const evalCaseStartedEventSchema = evalEventVariant(
  'case_started',
  Schema.Struct({
    run_id: evalRunIdSchema,
    test_id: resourceIdSchema,
    case_id: resourceIdSchema,
    configured_index: nonnegativeIntegerSchema,
  }),
);

const evalCaseCompletedEventSchema = evalEventVariant(
  'case_completed',
  Schema.Struct({
    run_id: evalRunIdSchema,
    test_id: resourceIdSchema,
    case_id: resourceIdSchema,
    configured_index: nonnegativeIntegerSchema,
    recorded: Schema.optional(Schema.Literal(false)),
    completion_index: nonnegativeIntegerSchema,
    turn_receipts: Schema.optional(storyTurnReceiptsSchema),
    outcome: caseOutcomeSchema,
    verdict: caseVerdictSchema,
    // Absent when the metrics do not fit the event.
    metrics: Schema.optional(metricOutcomesSchema),
    // Absent on a passing case.
    reason: Schema.optional(caseReasonSchema),
  }),
);

const evalRunCompletedEventSchema = evalEventVariant(
  'run_completed',
  Schema.Struct({
    run_id: evalRunIdSchema,
    status: Schema.Literals(['completed', 'failed', 'cancelled']),
    summary: evalRunSummarySchema,
  }),
);

const evalRunResultPayloadFields = {
  pass_gates: Schema.optional(Schema.Array(evalPassGateResultSchema)),
  agent_ids: Schema.optional(Schema.Array(resourceIdSchema)),
  run_id: evalRunIdSchema,
  snapshot_hash: sha256Schema,
  status: Schema.Literal('completed'),
  summary: evalRunSummarySchema,
  selection: Schema.optional(selectionResultSchema),
  ...sampledCaseFields,
  baseline_run_id: Schema.optional(evalRunIdSchema),
  baseline_comparison: Schema.optional(baselineComparisonSchema),
  junit_path: Schema.optional(Schema.NonEmptyString),
};

const passingEvalRunResultSchema = Schema.Struct({
  ...cliSuccessResultSchema.fields,
  command: Schema.Literal('eval.run'),
  result: Schema.Struct({
    ...evalRunResultPayloadFields,
    failing_cases: Schema.optional(failingCaseListSchema.fields.failing_cases),
    omitted_failing_cases: Schema.optional(failingCaseListSchema.fields.omitted_failing_cases),
    verdict: Schema.Literal('pass'),
  }),
});

const failingEvalRunResultSchema = Schema.Struct({
  ...cliSuccessResultSchema.fields,
  command: Schema.Literal('eval.run'),
  result: Schema.Struct({
    ...evalRunResultPayloadFields,
    ...failingCaseListSchema.fields,
    verdict: Schema.Literal('fail'),
  }),
});

const failedEvalRunResultSchema = Schema.Struct({
  ...cliFailureResultSchema.fields,
  command: Schema.Literal('eval.run'),
});

/** Binds every stable process exit to the shared result-envelope variant. */
const evalFinalResultDataSchema = Schema.Union([
  Schema.Struct({ exit_code: Schema.Literal(0), result: passingEvalRunResultSchema }),
  Schema.Struct({ exit_code: Schema.Literal(1), result: failingEvalRunResultSchema }),
  // Exit 1 also covers user-data validation that fails before an eval run is created.
  Schema.Struct({
    exit_code: Schema.Literals([1, 2, 3, 4, 130]),
    result: failedEvalRunResultSchema,
  }),
]);

const evalResultEventSchema = evalEventVariant('result', evalFinalResultDataSchema);

/** Narrows `attest.cli-event` to the append-only eval orchestration vocabulary. */
const evalEventSchema = Schema.Union([
  evalRunStartedEventSchema,
  evalCaseStartedEventSchema,
  evalCaseCompletedEventSchema,
  evalRunCompletedEventSchema,
  evalResultEventSchema,
]);

type EvalEvent = typeof evalEventSchema.Type;

type EvalFinalResultData = typeof evalFinalResultDataSchema.Type;

type EvalRunFailureDetails = typeof evalRunFailureDetailsSchema.Type;

type EvalRunSummary = typeof evalRunSummarySchema.Type;

export {
  evalCaseCompletedEventSchema,
  evalCaseStartedEventSchema,
  evalEventSchema,
  evalFinalResultDataSchema,
  evalPassGateResultSchema,
  evalResultEventSchema,
  evalRunCompletedEventSchema,
  evalRunFailureDetailsSchema,
  evalRunStartedEventSchema,
  evalRunSummarySchema,
  type EvalEvent,
  type EvalPassGateResult,
  type EvalFinalResultData,
  type EvalRunFailureDetails,
  type EvalRunSummary,
};
