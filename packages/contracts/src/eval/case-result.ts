import * as Schema from 'effect/Schema';

import { jsonValueSchema, resourceIdSchema } from '../project/shared.js';
import { nonnegativeIntegerSchema, timestampSchema } from '../schema/scalars.js';
import { caseOutcomeSchema } from './execution.js';

/** Longest reason, in UTF-16 units, so one always fits a terminal line and a JSONL event. */
const CASE_REASON_LIMIT = 300;

/** Most cases a run result names; `attest show run` lists the rest. */
const FAILING_CASE_LIMIT = 20;

const caseReasonSchema = Schema.NonEmptyString.check(Schema.isMaxLength(CASE_REASON_LIMIT));

const caseResultVerdictSchema = Schema.Literals(['pass', 'fail', 'error']);

const durationSchema = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));

/** Names one case that did not pass and says why in one line. */
const failingCaseSchema = Schema.Struct({
  test_id: resourceIdSchema,
  case_id: resourceIdSchema,
  verdict: Schema.Literals(['fail', 'error']),
  reason: caseReasonSchema,
});

/** The bounded list of cases that did not pass, in configured order, and how many it leaves out. */
const failingCaseListSchema = Schema.Struct({
  failing_cases: Schema.Array(failingCaseSchema).check(Schema.isMaxLength(FAILING_CASE_LIMIT)),
  omitted_failing_cases: nonnegativeIntegerSchema,
});

/** One case as `attest show run` lists it. */
const caseResultSchema = Schema.Struct({
  test_id: Schema.NonEmptyString,
  case_id: Schema.NonEmptyString,
  verdict: caseResultVerdictSchema,
  duration_ms: durationSchema,
  metrics: Schema.Array(
    Schema.Union([
      Schema.Struct({
        name: Schema.NonEmptyString,
        status: Schema.Literal('evaluated'),
        score: Schema.Finite,
        pass: Schema.Boolean,
      }),
      Schema.Struct({ name: Schema.NonEmptyString, status: Schema.Literal('error') }),
    ]),
  ),
  reason: Schema.optional(caseReasonSchema),
});

const caseMetricIdentityFields = {
  name: Schema.NonEmptyString,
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
  }),
  Schema.Struct({
    ...caseMetricIdentityFields,
    status: Schema.Literal('error'),
    error: Schema.Struct({ kind: Schema.NonEmptyString, message: Schema.NonEmptyString }),
  }),
]);

/** Sizes a trace without repeating its payloads. */
const traceSummarySchema = Schema.Struct({
  trace_id: Schema.String,
  span_count: nonnegativeIntegerSchema,
  error_span_count: nonnegativeIntegerSchema,
  duration_ms: durationSchema,
  spans_by_kind: Schema.Record(Schema.String, nonnegativeIntegerSchema),
});

/**
 * One case as `attest show case` prints it. A run does not store `expected`, so it comes from the
 * project: `confirmed` means the authored case is unchanged since the run, `none` means it has no
 * expected value, and `unconfirmed` means it changed or is gone, so no value is given.
 */
const caseDetailSchema = Schema.Struct({
  run_id: Schema.NonEmptyString,
  test_id: Schema.NonEmptyString,
  case_id: Schema.NonEmptyString,
  verdict: caseResultVerdictSchema,
  reason: Schema.optional(caseReasonSchema),
  outcome: caseOutcomeSchema,
  started_at: timestampSchema,
  duration_ms: durationSchema,
  attempt_count: nonnegativeIntegerSchema,
  input: jsonValueSchema,
  expected_state: Schema.Literals(['confirmed', 'none', 'unconfirmed']),
  expected: Schema.optional(jsonValueSchema),
  output: Schema.optional(jsonValueSchema),
  error: Schema.optional(
    Schema.Struct({ code: Schema.optional(Schema.String), message: Schema.String }),
  ),
  lifecycle_error: Schema.optional(Schema.String),
  stderr_excerpt: Schema.optional(Schema.String),
  metrics: Schema.Array(caseMetricDetailSchema),
  trace: Schema.optional(traceSummarySchema),
});

type CaseDetail = typeof caseDetailSchema.Type;

type CaseResult = typeof caseResultSchema.Type;

type FailingCase = typeof failingCaseSchema.Type;

type FailingCaseList = typeof failingCaseListSchema.Type;

type TraceSummary = typeof traceSummarySchema.Type;

export {
  CASE_REASON_LIMIT,
  FAILING_CASE_LIMIT,
  caseDetailSchema,
  caseReasonSchema,
  caseResultSchema,
  failingCaseListSchema,
  type CaseDetail,
  type CaseResult,
  type FailingCase,
  type FailingCaseList,
  type TraceSummary,
};
