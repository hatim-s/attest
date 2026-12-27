import * as Schema from 'effect/Schema';

import { storyCorrectionSchema } from '../agent/protocol.js';
import { jsonValueSchema, resourceIdSchema } from '../project/shared.js';
import { nonnegativeIntegerSchema, timestampSchema } from '../schema/scalars.js';
import { caseOutcomeSchema, caseVerdictSchema } from './execution.js';
import { evalRunIdSchema } from './run.js';

/** Longest reason, in UTF-16 units, so one always fits a terminal line and a JSONL event. */
const CASE_REASON_LIMIT = 300;

/** Longest input excerpt, in UTF-16 units. */
const INPUT_EXCERPT_LIMIT = 200;

/** Most cases a run result names; `tasdiq show run` lists the rest. */
const FAILING_CASE_LIMIT = 20;

/** Most regressed cases a run result names; `tasdiq diff` lists the rest. */
const REGRESSED_CASE_LIMIT = 20;

/** Most tool calls a trace summary names. */
const TOOL_CALL_LIMIT = 20;

const caseReasonSchema = Schema.NonEmptyString.check(Schema.isMaxLength(CASE_REASON_LIMIT));

const inputExcerptSchema = Schema.NonEmptyString.check(Schema.isMaxLength(INPUT_EXCERPT_LIMIT));

const durationSchema = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));

/** Names a metric result. `turn_id` is the story turn it graded, and is absent for any other case. */
const metricNameFields = {
  metric_id: Schema.NonEmptyString,
  turn_id: Schema.optional(Schema.NonEmptyString),
};

/** What each metric concluded, without its text; an errored metric has a kind and no score. */
const metricOutcomesSchema = Schema.Array(
  Schema.Union([
    Schema.Struct({
      ...metricNameFields,
      status: Schema.Literal('evaluated'),
      score: Schema.Finite,
      pass: Schema.Boolean,
    }),
    Schema.Struct({
      ...metricNameFields,
      status: Schema.Literal('error'),
      kind: Schema.NonEmptyString,
    }),
  ]),
);

/**
 * Names one case that did not pass, with its input and the reason in one line each. A long list
 * leaves out `metrics`, and then `input_excerpt`.
 */
const failingCaseSchema = Schema.Struct({
  test_id: resourceIdSchema,
  case_id: resourceIdSchema,
  verdict: caseVerdictSchema.pick(['fail', 'error']),
  input_excerpt: Schema.optional(inputExcerptSchema),
  metrics: Schema.optional(metricOutcomesSchema),
  reason: caseReasonSchema,
});

/** The bounded list of cases that did not pass, in configured order, and how many it leaves out. */
const failingCaseListSchema = Schema.Struct({
  failing_cases: Schema.Array(failingCaseSchema).check(Schema.isMaxLength(FAILING_CASE_LIMIT)),
  omitted_failing_cases: nonnegativeIntegerSchema,
});

const caseIdentitySchema = Schema.Struct({ test_id: resourceIdSchema, case_id: resourceIdSchema });

/** The cases a sampled run picked, bounded like the failing list. Absent without sampling. */
const sampledCaseFields = {
  sampled_cases: Schema.optional(Schema.Array(caseIdentitySchema)),
  omitted_sampled_cases: Schema.optional(nonnegativeIntegerSchema),
};

/**
 * How a run compares with the baseline it was given. `counts` has the names and meaning `tasdiq
 * diff` gives them. `newly_errored_count` counts the cases that error now and did not in the baseline.
 */
const baselineComparisonSchema = Schema.Struct({
  baseline_run_id: evalRunIdSchema,
  counts: Schema.Struct({
    added: nonnegativeIntegerSchema,
    removed: nonnegativeIntegerSchema,
    fixed: nonnegativeIntegerSchema,
    regressed: nonnegativeIntegerSchema,
    still_passing: nonnegativeIntegerSchema,
    still_failing: nonnegativeIntegerSchema,
  }),
  newly_errored_count: nonnegativeIntegerSchema,
  regressed_cases: Schema.Array(caseIdentitySchema).check(Schema.isMaxLength(REGRESSED_CASE_LIMIT)),
  omitted_regressed_cases: nonnegativeIntegerSchema,
});

/** One case as `tasdiq show run` lists it. */
const caseResultSchema = Schema.Struct({
  test_id: Schema.NonEmptyString,
  case_id: Schema.NonEmptyString,
  verdict: caseVerdictSchema,
  duration_ms: durationSchema,
  input_excerpt: Schema.optional(inputExcerptSchema),
  metrics: metricOutcomesSchema,
  reason: Schema.optional(caseReasonSchema),
});

const caseMetricIdentityFields = {
  ...metricNameFields,
  kind: Schema.Literals(['assertion', 'exec', 'judge']),
  rationale: Schema.optional(Schema.String),
};

const caseMetricDetailSchema = Schema.Union([
  Schema.Struct({
    ...caseMetricIdentityFields,
    status: Schema.Literal('evaluated'),
    score: Schema.Finite,
    pass: Schema.Boolean,
    failed_checks: Schema.Array(Schema.String),
    corrections: Schema.optional(Schema.Array(storyCorrectionSchema)),
  }),
  Schema.Struct({
    ...caseMetricIdentityFields,
    status: Schema.Literal('error'),
    error: Schema.Struct({
      kind: Schema.NonEmptyString,
      message: Schema.NonEmptyString,
      stderr_excerpt: Schema.optional(Schema.String),
    }),
  }),
]);

const caseErrorSchema = Schema.Struct({
  code: Schema.optional(Schema.String),
  message: Schema.String,
});

const generatedTurnSchema = Schema.Struct({
  writer: Schema.Union([
    Schema.Struct({ agent_id: resourceIdSchema }),
    Schema.Struct({ model: Schema.NonEmptyString }),
  ]),
  instructions: Schema.String,
});

const caseTurnFields = {
  turn_id: Schema.NonEmptyString,
  turn_index: nonnegativeIntegerSchema,
  verdict: caseVerdictSchema,
  duration_ms: durationSchema,
  generated_by: Schema.optional(generatedTurnSchema),
  input: Schema.optional(jsonValueSchema),
  expected: Schema.optional(jsonValueSchema),
  metrics: Schema.Array(caseMetricDetailSchema),
};

/** One turn of a story, including how it ended. */
const caseTurnSchema = Schema.Union([
  Schema.Struct({ ...caseTurnFields, ended_by: Schema.Literal('output'), output: jsonValueSchema }),
  Schema.Struct({
    ...caseTurnFields,
    ended_by: Schema.Literal('agent_error'),
    error: caseErrorSchema,
  }),
  Schema.Struct({
    ...caseTurnFields,
    ended_by: Schema.Literal('writer_error'),
    generated_by: generatedTurnSchema,
    error: caseErrorSchema,
  }),
  Schema.Struct({
    ...caseTurnFields,
    ended_by: Schema.Literal('hook_error'),
    error: caseErrorSchema,
    output: Schema.optional(jsonValueSchema),
  }),
]);

/** Something Tasdiq noticed about a case that did not change its verdict by itself. */
const caseWarningSchema = Schema.Struct({
  code: Schema.NonEmptyString,
  message: Schema.NonEmptyString,
  path: Schema.optional(Schema.String),
});

/** Sizes a trace without repeating its payloads. */
const traceSummarySchema = Schema.Struct({
  trace_id: Schema.String,
  span_count: nonnegativeIntegerSchema,
  error_span_count: nonnegativeIntegerSchema,
  duration_ms: durationSchema,
  spans_by_kind: Schema.Record(Schema.String, nonnegativeIntegerSchema),
  /** Tool names in the order the calls started. */
  tool_calls: Schema.Array(Schema.String).check(Schema.isMaxLength(TOOL_CALL_LIMIT)),
  omitted_tool_calls: nonnegativeIntegerSchema,
});

/**
 * One stored case as `tasdiq show case` prints it.
 * For a story, `turns` holds every turn, and the fields beside it describe the last one.
 */
const caseDetailSchema = Schema.Struct({
  run_id: Schema.NonEmptyString,
  test_id: Schema.NonEmptyString,
  case_id: Schema.NonEmptyString,
  verdict: caseVerdictSchema,
  reason: Schema.optional(caseReasonSchema),
  outcome: caseOutcomeSchema,
  started_at: timestampSchema,
  duration_ms: durationSchema,
  attempt_count: nonnegativeIntegerSchema,
  input: Schema.optional(jsonValueSchema),
  warnings: Schema.Array(caseWarningSchema),
  tags: Schema.optional(Schema.Array(Schema.String)),
  folder: Schema.optional(Schema.String),
  expected: Schema.optional(jsonValueSchema),
  output: Schema.optional(jsonValueSchema),
  error: Schema.optional(caseErrorSchema),
  lifecycle_error: Schema.optional(Schema.String),
  stderr_excerpt: Schema.optional(Schema.String),
  metrics: Schema.Array(caseMetricDetailSchema),
  turns: Schema.optional(Schema.Array(caseTurnSchema)),
  trace: Schema.optional(traceSummarySchema),
});

type BaselineComparison = typeof baselineComparisonSchema.Type;

type CaseDetail = typeof caseDetailSchema.Type;

type CaseResult = typeof caseResultSchema.Type;

type CaseTurn = typeof caseTurnSchema.Type;

type FailingCase = typeof failingCaseSchema.Type;

type FailingCaseList = typeof failingCaseListSchema.Type;

type MetricOutcomes = typeof metricOutcomesSchema.Type;

type SampledCaseList = Schema.Struct.Type<typeof sampledCaseFields>;

type TraceSummary = typeof traceSummarySchema.Type;

export {
  CASE_REASON_LIMIT,
  FAILING_CASE_LIMIT,
  INPUT_EXCERPT_LIMIT,
  REGRESSED_CASE_LIMIT,
  TOOL_CALL_LIMIT,
  baselineComparisonSchema,
  caseDetailSchema,
  caseReasonSchema,
  caseResultSchema,
  failingCaseListSchema,
  metricNameFields,
  metricOutcomesSchema,
  sampledCaseFields,
  type BaselineComparison,
  type CaseDetail,
  type CaseResult,
  type CaseTurn,
  type FailingCase,
  type FailingCaseList,
  type MetricOutcomes,
  type SampledCaseList,
  type TraceSummary,
};
