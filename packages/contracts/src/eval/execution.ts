import { storyTurnIdentitySchema } from '../agent/protocol.js';
import { safeIntegerSchema, positiveIntegerSchema } from '../schema/scalars.js';
import { stripStruct } from '../schema/objects.js';
import * as Schema from 'effect/Schema';

/**
 * Terminal classification of one executed case. The runner produces it and the store persists
 * it, so both read the same enum.
 */
const caseOutcomeSchema = Schema.Literals([
  'completed',
  'invocation_error',
  'timeout',
  'cancelled',
]);

/**
 * Every way a case can end before it has an evaluable envelope. All but `case_runner_failed`, which
 * means that Attest could not run the case, come from the agent invocation
 * (docs/specs/agent-contract.md, execution semantics). The store persists these values verbatim,
 * so they are append-only within a contract version.
 */
const invocationErrorCodeSchema = Schema.Literals([
  'spawn_failed',
  'missing_credentials',
  'invalid_model',
  'provider_error',
  'timeout',
  'output_cap_exceeded',
  'nonzero_exit',
  'http_status',
  'network',
  'invalid_envelope',
  'cancelled',
  'case_runner_failed',
  'input_mapping_failed',
]);

/** Codes that name a mistake in the agent definition or its settings, so a second call repeats them. */
const PERMANENT_INVOCATION_ERRORS: ReadonlySet<InvocationErrorCode> = new Set([
  'missing_credentials',
  'invalid_model',
  'input_mapping_failed',
]);

/** Reports whether calling the agent again, with nothing changed, would fail the same way. */
const isPermanentInvocationError = (code: InvocationErrorCode): boolean =>
  PERMANENT_INVOCATION_ERRORS.has(code);

/** Recoverable problems reported alongside a successfully parsed agent response. */
const warningCodeSchema = Schema.Literals([
  'unknown_field',
  'invalid_trace',
  'dropped_artifacts',
  'process_cleanup_unconfirmed',
  'transport_cleanup_unconfirmed',
  'output_truncated',
  'process_observer_missing',
]);

/** How a case or a story turn ended. */
const caseVerdictSchema = Schema.Literals(['pass', 'fail', 'error']);

const storyTurnReceiptsSchema = Schema.Array(
  Schema.Struct({
    ...storyTurnIdentitySchema.fields,
    verdict: caseVerdictSchema,
    path: Schema.NonEmptyString,
  }),
);

/**
 * Transport metadata recorded per invocation attempt and per case. Free-text failures are capped
 * so a hostile hook or sandbox cannot grow a stored record without bound.
 */
const invocationDiagnosticsSchema = stripStruct({
  stderrExcerpt: Schema.optional(Schema.String),
  exitCode: Schema.optional(safeIntegerSchema),
  httpStatus: Schema.optional(safeIntegerSchema),
  remoteJobId: Schema.optional(
    Schema.Union([Schema.String, Schema.Finite.check(Schema.isFinite())]),
  ),
  unreapedProcessIds: Schema.optional(Schema.Array(positiveIntegerSchema)),
  lifecycleError: Schema.optional(Schema.String.check(Schema.isMaxLength(4096))),
  sandboxError: Schema.optional(Schema.String.check(Schema.isMaxLength(4096))),
  sandboxCleanupConfirmed: Schema.optional(Schema.Boolean),
  sandboxCompletionConfirmed: Schema.optional(Schema.Boolean),
});

type CaseOutcome = typeof caseOutcomeSchema.Type;

type InvocationDiagnostics = typeof invocationDiagnosticsSchema.Type;

type InvocationErrorCode = typeof invocationErrorCodeSchema.Type;

type WarningCode = typeof warningCodeSchema.Type;

export {
  storyTurnReceiptsSchema,
  caseOutcomeSchema,
  caseVerdictSchema,
  invocationDiagnosticsSchema,
  invocationErrorCodeSchema,
  isPermanentInvocationError,
  warningCodeSchema,
  type CaseOutcome,
  type InvocationDiagnostics,
  type InvocationErrorCode,
  type WarningCode,
};
