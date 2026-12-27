import { stripStruct, looseStruct } from '@attest/contracts';
import {
  agentErrorSchema,
  agentRequestSchema,
  storyCorrectionSchema,
  invocationDiagnosticsSchema,
  invocationErrorCodeSchema,
  inlineArtifactSchema,
  rawExcerptSchema,
  traceSchema,
  warningCodeSchema,
  type RawExcerpt,
} from '@attest/contracts';
import * as Schema from 'effect/Schema';
import * as SchemaGetter from 'effect/SchemaGetter';
import { recordedAgentRequestSchema, recordedStoryDiagnostics } from './recorded-alpha-runs.js';
import { indexedTimestampSchema } from '../../records/dashboard-schemas.js';
import { caseVerdictSchema } from '../../records/projection-schemas.js';

const isoTimestampSchema = Schema.String.check(
  Schema.makeFilter(
    (value) =>
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u.test(value) &&
      Number.isFinite(Date.parse(value)),
    { message: 'must be an ISO timestamp' },
  ),
);

const nonemptyStringSchema = Schema.String.check(Schema.isMinLength(1));

const durationSchema = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));

const warningSchema = stripStruct({
  path: Schema.String,
  message: Schema.String,
  code: warningCodeSchema,
});

const attemptSchemaFor = (rawExcerpt: Schema.ConstraintDecoder<RawExcerpt>) => {
  const attemptBase = {
    diagnostics: invocationDiagnosticsSchema,
    durationMs: durationSchema,
    rawExcerpt: Schema.optional(rawExcerpt),
    warnings: Schema.Array(warningSchema),
  };

  return Schema.Union([
    Schema.Struct({ ...attemptBase, status: Schema.Literal('ok') }),
    Schema.Struct({
      ...attemptBase,
      status: Schema.Literal('invocation_error'),
      errorCode: invocationErrorCodeSchema,
      errorMessage: Schema.String,
    }),
  ]);
};

const storedAttemptSchema = attemptSchemaFor(rawExcerptSchema);

// Read side only. Before "fix(executor): hash the received body on mapped HTTP cap overflow"
// (5f8a023), mapped HTTP cap overflow stored `truncated: true` with no sha256, and the digest of
// the dropped bytes cannot be rebuilt from the prefix. Dropping only the truncation refine admits
// that one shape so those runs stay readable; writes keep the strict schema. Remove this once the
// alpha databases written before that commit are gone.
const recordedAttemptSchema = attemptSchemaFor(Schema.Struct(rawExcerptSchema.fields));

const metricBase = {
  metricName: nonemptyStringSchema,
  kind: Schema.Literals(['assertion', 'exec', 'judge']),
  rationale: Schema.optional(Schema.String),
  details: Schema.optional(Schema.Json),
  judgeIo: Schema.optional(Schema.Json),
  durationMs: Schema.optional(durationSchema),
};

const storedMetricEvaluationSchema = Schema.Union([
  Schema.Struct({
    ...metricBase,
    status: Schema.Literal('evaluated'),
    score: Schema.Finite,
    pass: Schema.Boolean,
    corrections: Schema.optional(Schema.Array(storyCorrectionSchema)),
  }),
  Schema.Struct({
    ...metricBase,
    status: Schema.Literal('error'),
    error: stripStruct({ message: nonemptyStringSchema, kind: nonemptyStringSchema }),
  }),
]);

const generatedTurnSchema = Schema.Struct({
  writer: Schema.Union([
    Schema.Struct({ agent_id: nonemptyStringSchema }),
    Schema.Struct({ model: Schema.NonEmptyString }),
  ]),
  instructions: Schema.String,
  duration_ms: durationSchema,
  usage: Schema.optional(
    Schema.Struct({
      input_tokens: Schema.optional(Schema.Finite),
      output_tokens: Schema.optional(Schema.Finite),
    }),
  ),
});

const storedStoryTurnFields = {
  turn_id: nonemptyStringSchema,
  turn_index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  verdict: caseVerdictSchema,
  path: Schema.NonEmptyString,
  expected: Schema.optional(Schema.Json),
  input: Schema.optional(Schema.Json),
  artifacts: Schema.Array(inlineArtifactSchema),
  metrics: Schema.Array(storedMetricEvaluationSchema),
  started_at: isoTimestampSchema,
  duration_ms: durationSchema,
  generated: Schema.optional(generatedTurnSchema),
};

/** Resolved turn evidence stored in the case diagnostics JSON and exported with the case. */
const storedStoryTurnSchema = Schema.Union([
  Schema.Struct({
    ...storedStoryTurnFields,
    ended_by: Schema.Literal('output'),
    output: Schema.Json,
  }),
  Schema.Struct({
    ...storedStoryTurnFields,
    ended_by: Schema.Literal('agent_error'),
    error: agentErrorSchema,
  }),
  Schema.Struct({
    ...storedStoryTurnFields,
    ended_by: Schema.Literal('writer_error'),
    error: agentErrorSchema,
    generated: generatedTurnSchema,
  }),
  Schema.Struct({
    ...storedStoryTurnFields,
    ended_by: Schema.Literal('hook_error'),
    error: agentErrorSchema,
    // Absent when the hook failed before the agent answered.
    output: Schema.optional(Schema.Json),
  }),
]);

const caseDiagnosticsSchema = stripStruct({
  ...invocationDiagnosticsSchema.from.schema.fields,
  storyTurns: Schema.optional(Schema.Array(storedStoryTurnSchema)),
  caseDefinition: Schema.optional(
    Schema.Struct({
      expected: Schema.optional(Schema.Json),
      tags: Schema.optional(Schema.Array(Schema.String)),
      folder: Schema.optional(Schema.String),
    }),
  ),
});

const recordedCaseDiagnosticsSchema = Schema.Unknown.pipe(
  Schema.decodeTo(Schema.Unknown, {
    decode: recordedStoryDiagnostics,
    encode: SchemaGetter.passthrough(),
  }),
  Schema.decodeTo(caseDiagnosticsSchema),
);

const executionBase = {
  caseId: nonemptyStringSchema,
  suiteName: nonemptyStringSchema,
  request: agentRequestSchema,
  startedAt: isoTimestampSchema,
  durationMs: durationSchema,
  warnings: Schema.Array(warningSchema),
  diagnostics: caseDiagnosticsSchema,
  attempts: Schema.Array(storedAttemptSchema),
  expectedMetrics: Schema.Array(Schema.String),
};

const completedExecutionFields = {
  ...executionBase,
  outcome: Schema.Literal('completed'),
  // Only error and artifacts are typed: verdicts read error, the dashboard lists artifacts, and the
  // rest of the envelope is opaque evidence.
  response: looseStruct({
    error: Schema.optional(agentErrorSchema),
    artifacts: Schema.optional(Schema.Array(inlineArtifactSchema)),
  }),
  trace: Schema.optional(traceSchema),
};

const failedExecutionFields = {
  ...executionBase,
  request: Schema.NullOr(agentRequestSchema),
  outcome: Schema.Literals(['invocation_error', 'timeout', 'cancelled']),
  errorCode: invocationErrorCodeSchema,
  errorMessage: Schema.String,
};

// Strict branches reject fields that belong to the other outcome, such as a response on a timeout.
const storedCaseExecutionSchema = Schema.Union([
  Schema.Struct(completedExecutionFields),
  Schema.Struct(failedExecutionFields),
]);

const summarySchema = stripStruct({
  totalCases: Schema.Finite.check(Schema.isInt()).check(Schema.isGreaterThanOrEqualTo(0)),
  passedCases: Schema.Finite.check(Schema.isInt()).check(Schema.isGreaterThanOrEqualTo(0)),
  failedCases: Schema.Finite.check(Schema.isInt()).check(Schema.isGreaterThanOrEqualTo(0)),
  errorCases: Schema.Finite.check(Schema.isInt()).check(Schema.isGreaterThanOrEqualTo(0)),
  metricErrorCount: Schema.Finite.check(Schema.isInt()).check(Schema.isGreaterThanOrEqualTo(0)),
});

/** Case counts across a run's evals. `planned` is null when any eval's plan is unknown. */
const runCoverageSchema = stripStruct({
  planned: Schema.NullOr(Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))),
  recorded: Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  skipped: Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
});

const runMetadataSchema = stripStruct({
  schemaId: nonemptyStringSchema,
  configHash: nonemptyStringSchema,
  configJson: Schema.String,
  gitSha: Schema.optional(Schema.String),
  gitBranch: Schema.optional(Schema.String),
  labels: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});

const runRecordBaseSchema = stripStruct({
  ...runMetadataSchema.from.schema.fields,
  id: nonemptyStringSchema,
  createdAt: indexedTimestampSchema,
  summary: Schema.optional(summarySchema),
  /** Read from the stored per-eval totals, like `summary`; absent when the run has none. */
  coverage: Schema.optional(runCoverageSchema),
});

const runFailureReasonSchema = Schema.Union([
  Schema.Struct({ code: Schema.Literal('interrupted') }),
  Schema.Struct({ code: Schema.Literal('hook_failed'), message: nonemptyStringSchema }),
]);

type RunFailureReason = typeof runFailureReasonSchema.Type;

const runRecordSchema = Schema.Union([
  stripStruct({
    ...runRecordBaseSchema.from.schema.fields,
    status: Schema.Literal('running'),
    finishedAt: Schema.optional(Schema.Undefined),
  }),
  stripStruct({
    ...runRecordBaseSchema.from.schema.fields,
    status: Schema.Literals(['completed', 'failed', 'cancelled']),
    finishedAt: isoTimestampSchema,
    reason: Schema.optional(runFailureReasonSchema),
  }),
]);

const caseRecordFields = {
  verdict: Schema.optional(caseVerdictSchema),
  diagnostics: recordedCaseDiagnosticsSchema,
  rowId: nonemptyStringSchema,
  runId: nonemptyStringSchema,
  inputHash: nonemptyStringSchema,
  attempts: Schema.Array(recordedAttemptSchema),
  metrics: Schema.Array(storedMetricEvaluationSchema),
};

const caseRecordSchema = Schema.Union([
  Schema.Struct({
    ...completedExecutionFields,
    ...caseRecordFields,
    request: recordedAgentRequestSchema,
  }),
  Schema.Struct({
    ...failedExecutionFields,
    ...caseRecordFields,
    request: Schema.NullOr(recordedAgentRequestSchema),
  }),
]);

const [evaluatedMetricSchema, erroredMetricSchema] = storedMetricEvaluationSchema.members;

/** The metric facts a comparison reads. Only an evaluated metric carries a score and a pass. */
const diffMetricSchema = Schema.Union([
  Schema.Struct({
    metricName: metricBase.metricName,
    status: evaluatedMetricSchema.fields.status,
    score: evaluatedMetricSchema.fields.score,
    pass: evaluatedMetricSchema.fields.pass,
  }),
  Schema.Struct({
    metricName: metricBase.metricName,
    status: erroredMetricSchema.fields.status,
  }),
]);

/** The case facts a comparison reads, so hosts can skip the request, response and trace. */
const diffCaseSchema = Schema.Struct({
  suiteName: executionBase.suiteName,
  caseId: executionBase.caseId,
  inputHash: caseRecordFields.inputHash,
  verdict: caseVerdictSchema,
  metrics: Schema.Array(diffMetricSchema),
});

type CaseRecord = typeof caseRecordSchema.Type;

type DiffCase = typeof diffCaseSchema.Type;

type RunMetadata = typeof runMetadataSchema.Type;

/** Status narrows lifecycle timestamps so terminal readers can rely on finishedAt. */
type RunRecord = typeof runRecordSchema.Type;

type RunSummary = typeof summarySchema.Type;

type RunCoverage = typeof runCoverageSchema.Type;

type StoredAttempt = typeof storedAttemptSchema.Type;

type StoredStoryTurn = typeof storedStoryTurnSchema.Type;

type StoredCaseExecution = typeof storedCaseExecutionSchema.Type;

type StoredMetricEvaluation = typeof storedMetricEvaluationSchema.Type;

export {
  caseRecordSchema,
  diffCaseSchema,
  runRecordSchema,
  storedCaseExecutionSchema,
  storedStoryTurnSchema,
  type StoredStoryTurn,
  storedMetricEvaluationSchema,
  type CaseRecord,
  type DiffCase,
  type RunMetadata,
  runFailureReasonSchema,
  type RunFailureReason,
  type RunRecord,
  type RunSummary,
  type RunCoverage,
  type StoredAttempt,
  type StoredCaseExecution,
  type StoredMetricEvaluation,
};
