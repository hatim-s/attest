import {
  isJsonArray,
  isJsonObject,
  isNumber,
  isString,
  type AgentErrorResponse,
  type AgentRequest,
  type AgentResponse,
  type ContractWarning,
  type JsonValue,
  type RawExcerpt,
  type Span,
  type Trace,
  type TestCase,
} from '@attest/contracts';
import type { StoredAttempt, StoredMetricEvaluation } from '@attest/core';
import {
  AgentInvocationError,
  REDACTED,
  redactCutText,
  redactName,
  redactNames,
  redactNumber,
  redactTransportText,
  toStoredDiagnostics,
  type InvocationResult,
} from '@attest/executor/invoke';

import { isSensitiveFieldName } from '../../../internal/redaction.js';

type Draft<T> = { -readonly [Field in keyof T]: T[Field] };

type ResponseCommon = Pick<AgentResponse, 'protocol' | 'trace'>;

type AttemptCommon = Pick<
  InvocationResult['attempts'][number],
  'diagnostics' | 'durationMs' | 'rawExcerpt' | 'warnings'
>;

type OkAttempt = Extract<InvocationResult['attempts'][number], { status: 'ok' }>;

/** An attempt and its redacted copy, offered so a later attempt can reuse shared payloads. */
type RedactedAttempt = { readonly source: OkAttempt; readonly redacted: OkAttempt };

type StoredAttemptCommon = Pick<
  StoredAttempt,
  'diagnostics' | 'durationMs' | 'rawExcerpt' | 'warnings'
>;

const REQUEST_FIELDS = new Set(['protocol', 'run_id', 'case_id', 'input', 'params', 'story']);

const RESPONSE_FIELDS = new Set(['protocol', 'output', 'error', 'trace']);

const TRACE_FIELDS = new Set(['schema', 'trace_id', 'spans']);

const SPAN_FIELDS = new Set([
  'span_id',
  'parent_span_id',
  'name',
  'kind',
  'start_time',
  'end_time',
  'status',
  'attributes',
  'events',
  'input',
  'output',
]);

const EVENT_FIELDS = new Set(['name', 'time', 'attributes']);

const STATUS_FIELDS = new Set(['code', 'message']);

/** Redacts JSON payload values and sensitive named fields without claiming their original type. */
// BOUNDARY: Agent extensions and probe output are untrusted; recursively sanitize them to finite JSON values and redact secrets before reporting.
const redactProbeValue = (value: unknown, secrets: readonly string[]): JsonValue => {
  if (value === null || typeof value === 'boolean') return value;

  if (typeof value === 'number') return redactNumber(value, secrets);

  if (typeof value === 'string') return redactTransportText(value, secrets);

  if (Array.isArray(value)) return value.map((entry) => redactProbeValue(entry, secrets));

  if (typeof value !== 'object') return null;

  return redactFields(
    Object.entries(value).filter(([, entry]) => entry !== undefined),
    secrets,
  );
};

/** Applies the same sensitive-name rule to payloads, extensions, and request parameters. */
// BOUNDARY: Untyped field values are recursively converted to JSON before publication.
const redactFields = (
  entries: readonly (readonly [string, unknown])[],
  secrets: readonly string[],
): Record<string, JsonValue> => {
  const names = redactNames(
    entries.map(([key]) => key),
    secrets,
  );

  return Object.fromEntries(
    entries.map(([key, value]) => [
      names.get(key) ?? REDACTED,
      isSensitiveFieldName(key) ? REDACTED : redactProbeValue(value, secrets),
    ]),
  );
};

// BOUNDARY: Agent schema catchall fields are untrusted extensions; each extension is sanitized to JsonValue and secret strings are removed.
const redactExtensions = (
  value: Record<string, unknown>,
  knownFields: ReadonlySet<string>,
  secrets: readonly string[],
): Record<string, JsonValue> =>
  redactFields(
    Object.entries(value).filter(([key, entry]) => !knownFields.has(key) && entry !== undefined),
    secrets,
  );

const redactAttributes = (
  attributes: Record<string, string | number | boolean> | undefined,
  secrets: readonly string[],
): Record<string, string | number | boolean> | undefined => {
  if (attributes === undefined) return undefined;
  const names = redactNames(Object.keys(attributes), secrets);

  return Object.fromEntries(
    Object.entries(attributes).map(([key, value]) => [
      names.get(key) ?? REDACTED,
      isSensitiveFieldName(key)
        ? REDACTED
        : isString(value)
          ? redactTransportText(value, secrets)
          : isNumber(value)
            ? redactNumber(value, secrets)
            : value,
    ]),
  );
};

/** Redacts optional span status text while retaining the status code and extension fields. */
const redactSpanStatus = (status: Span['status'], secrets: readonly string[]): Span['status'] => {
  const redacted: Draft<Span['status']> = {
    ...redactExtensions(status, STATUS_FIELDS, secrets),
    code: status.code,
  };

  if (status.message !== undefined) redacted.message = redactTransportText(status.message, secrets);

  return redacted;
};

type SpanEvent = NonNullable<Span['events']>[number];

/** Retains event extensions and time while redacting the event name and attributes. */
const redactSpanEvent = (event: SpanEvent, secrets: readonly string[]): SpanEvent => {
  const redacted: Draft<SpanEvent> = {
    ...redactExtensions(event, EVENT_FIELDS, secrets),
    name: redactTransportText(event.name, secrets),
    time: event.time,
  };

  if (event.attributes !== undefined)
    redacted.attributes = redactAttributes(event.attributes, secrets);

  return redacted;
};

/** Redacts a span's payload while preserving its parent link and optional field presence. */
const redactSpan = (
  span: Span,
  spanIds: ReadonlyMap<string, string>,
  secrets: readonly string[],
): Span => {
  const redacted: Draft<Span> = {
    ...redactExtensions(span, SPAN_FIELDS, secrets),
    span_id: spanIds.get(span.span_id) ?? REDACTED,
    parent_span_id:
      span.parent_span_id === null
        ? null
        : (spanIds.get(span.parent_span_id) ?? redactName(span.parent_span_id, secrets)),
    name: redactTransportText(span.name, secrets),
    kind: span.kind,
    start_time: span.start_time,
    end_time: span.end_time,
    status: redactSpanStatus(span.status, secrets),
  };

  if (span.attributes !== undefined)
    redacted.attributes = redactAttributes(span.attributes, secrets);

  if (span.events !== undefined)
    redacted.events = span.events.map((event) => redactSpanEvent(event, secrets));

  if (span.input !== undefined) redacted.input = redactProbeValue(span.input, secrets);

  if (span.output !== undefined) redacted.output = redactProbeValue(span.output, secrets);

  return redacted;
};

/** Redacts trace text, including ids that hold a secret, while retaining enums and timestamps. */
const redactTrace = (trace: Trace, secrets: readonly string[]): Trace => {
  const spanIds = redactNames(
    trace.spans.map(({ span_id }) => span_id),
    secrets,
  );

  return {
    ...redactExtensions(trace, TRACE_FIELDS, secrets),
    schema: trace.schema,
    trace_id: redactName(trace.trace_id, secrets),
    spans: trace.spans.map((span) => redactSpan(span, spanIds, secrets)),
  };
};

/** Redacts caller data while retaining request identity and multi-turn structure. */
const redactAgentRequest = (request: AgentRequest, secrets: readonly string[]): AgentRequest => {
  const redacted: Draft<AgentRequest> = {
    ...redactExtensions(request, REQUEST_FIELDS, secrets),
    protocol: request.protocol,
    run_id: request.run_id,
    case_id: request.case_id,
    input: redactProbeValue(request.input, secrets),
  };

  if (request.params !== undefined)
    redacted.params = redactFields(Object.entries(request.params), secrets);

  if (request.story !== undefined) {
    redacted.story = {
      turn_id: request.story.turn_id,
      turn_index: request.story.turn_index,
      history: request.story.history.map(({ turn_id, input, output }) => ({
        turn_id,
        input: redactProbeValue(input, secrets),
        output: redactProbeValue(output, secrets),
      })),
      corrections: request.story.corrections.map(({ id, instruction }) => ({
        id: redactTransportText(id, secrets),
        instruction: redactTransportText(instruction, secrets),
      })),
    };
  }

  return redacted;
};

/** Retains authored grading evidence under the same redaction as the input. */
const redactCaseDefinition = (
  { expected, tags, folder }: TestCase,
  secrets: readonly string[],
) => ({
  expected: expected === undefined ? undefined : redactProbeValue(expected, secrets),
  tags: tags?.map((tag) => redactTransportText(tag, secrets)),
  folder: folder === undefined ? undefined : redactTransportText(folder, secrets),
});

/** Redacts response payloads while preserving the protocol and valid traces. */
const redactAgentResponse = (
  response: AgentResponse,
  secrets: readonly string[],
): AgentResponse => {
  const common: Draft<ResponseCommon> = {
    ...redactExtensions(response, RESPONSE_FIELDS, secrets),
    protocol: response.protocol,
  };

  if (response.trace !== undefined) common.trace = redactTrace(response.trace, secrets);

  if ('output' in response) {
    return { ...common, output: redactProbeValue(response.output, secrets) };
  }

  const error: Draft<AgentErrorResponse['error']> = {
    message: redactTransportText(response.error.message, secrets),
  };

  if (response.error.code !== undefined) error.code = redactName(response.error.code, secrets);

  return { ...common, error };
};

/** Redacts diagnostic text while retaining numeric values and optional field presence. */
const redactInvocationDiagnostics = (
  diagnostics: InvocationResult['diagnostics'],
  secrets: readonly string[],
): InvocationResult['diagnostics'] => {
  const redacted: InvocationResult['diagnostics'] = {};

  if (diagnostics.stderrExcerpt !== undefined)
    redacted.stderrExcerpt = redactCutText(diagnostics.stderrExcerpt, secrets);

  if (diagnostics.sandboxError !== undefined)
    redacted.sandboxError = redactTransportText(diagnostics.sandboxError, secrets);

  if (diagnostics.lifecycleError !== undefined)
    redacted.lifecycleError = redactTransportText(diagnostics.lifecycleError, secrets);

  if (diagnostics.sandboxCleanupConfirmed !== undefined)
    redacted.sandboxCleanupConfirmed = diagnostics.sandboxCleanupConfirmed;

  if (diagnostics.sandboxCompletionConfirmed !== undefined)
    redacted.sandboxCompletionConfirmed = diagnostics.sandboxCompletionConfirmed;

  if (diagnostics.exitCode !== undefined) redacted.exitCode = diagnostics.exitCode;

  if (diagnostics.httpStatus !== undefined) redacted.httpStatus = diagnostics.httpStatus;

  if (diagnostics.remoteJobId !== undefined)
    redacted.remoteJobId = isString(diagnostics.remoteJobId)
      ? redactName(diagnostics.remoteJobId, secrets)
      : redactNumber(diagnostics.remoteJobId, secrets);

  if (diagnostics.unreapedProcessIds !== undefined)
    redacted.unreapedProcessIds = [...diagnostics.unreapedProcessIds];

  return redacted;
};

/** Redacts warnings; a path names the field it is about, and an agent chooses its field names. */
const redactWarnings = (
  warnings: readonly ContractWarning[],
  secrets: readonly string[],
): ContractWarning[] =>
  warnings.map((warning) => ({
    code: warning.code,
    path: redactName(warning.path, secrets),
    message: redactTransportText(warning.message, secrets),
  }));

const redactRawExcerpt = (excerpt: RawExcerpt, secrets: readonly string[]): RawExcerpt => {
  const redacted: Draft<RawExcerpt> = {
    text: redactCutText({ text: excerpt.text, cut: excerpt.truncated ? 'end' : undefined }, secrets)
      .text,
    truncated: excerpt.truncated,
  };

  if (excerpt.sha256 !== undefined) redacted.sha256 = excerpt.sha256;

  return redacted;
};

/** Redacts a parse report's response, messages and paths while keeping its ok discriminant. */
const redactReport = (
  report: NonNullable<OkAttempt['report']>,
  secrets: readonly string[],
): NonNullable<OkAttempt['report']> =>
  report.ok
    ? {
        ok: true,
        value: redactAgentResponse(report.value, secrets),
        warnings: redactWarnings(report.warnings, secrets),
      }
    : {
        ok: false,
        errors: report.errors.map((error) => ({
          path: redactName(error.path, secrets),
          message: redactTransportText(error.message, secrets),
        })),
        warnings: redactWarnings(report.warnings, secrets),
      };

/**
 * Redacts one attempt's evidence. When `previous` holds the same `raw` or `report` object, its
 * redacted copy is reused: redaction is a pure function of the value and secrets, so the result
 * is identical and the walk over a large response runs once instead of twice.
 */
const redactAttempt = (
  attempt: InvocationResult['attempts'][number],
  secrets: readonly string[],
  previous?: RedactedAttempt,
): InvocationResult['attempts'][number] => {
  const common: AttemptCommon = {
    diagnostics: redactInvocationDiagnostics(attempt.diagnostics, secrets),
    durationMs: attempt.durationMs,
    warnings: redactWarnings(attempt.warnings, secrets),
  };

  if (attempt.rawExcerpt !== undefined)
    common.rawExcerpt = redactRawExcerpt(attempt.rawExcerpt, secrets);

  if (attempt.status === 'invocation_error') {
    return {
      ...common,
      status: 'invocation_error',
      error: new AgentInvocationError(
        attempt.error.code,
        redactTransportText(attempt.error.message, secrets),
        { retryable: attempt.error.retryable },
      ),
    };
  }

  const report = attempt.report;

  const redacted: OkAttempt = {
    ...common,
    status: 'ok',
    raw:
      previous !== undefined && previous.source.raw === attempt.raw
        ? previous.redacted.raw
        : redactProbeValue(attempt.raw, secrets),
  };

  if (report !== undefined) {
    // A reused report is always defined here; the fallback only guards the optional type.
    const reused = previous?.source.report === report ? previous.redacted.report : undefined;
    redacted.report = reused ?? redactReport(report, secrets);
  }

  return redacted;
};

/**
 * Redacts every text-bearing part of invocation evidence without changing schema fields. The
 * terminal result usually repeats the last attempt's `raw` and `report` objects, so it reuses
 * that attempt's redacted copies instead of walking the same response again.
 */
const redactInvocation = (
  invocation: InvocationResult,
  secrets: readonly string[],
): InvocationResult => {
  const attempts = invocation.attempts.map((attempt) => redactAttempt(attempt, secrets));
  const lastSource = invocation.attempts.at(-1);
  const lastRedacted = attempts.at(-1);

  const previous =
    lastSource?.status === 'ok' && lastRedacted?.status === 'ok'
      ? { source: lastSource, redacted: lastRedacted }
      : undefined;

  const terminal = redactAttempt(invocation, secrets, previous);

  return { ...terminal, attempts };
};

/** Converts a redacted attempt into its durable, schema-safe projection. */
const toStoredAttempt = (redacted: InvocationResult['attempts'][number]): StoredAttempt => {
  const common: Draft<StoredAttemptCommon> = {
    diagnostics: toStoredDiagnostics(redacted.diagnostics),
    durationMs: redacted.durationMs,
    warnings: redacted.warnings,
  };

  if (redacted.rawExcerpt !== undefined) common.rawExcerpt = redacted.rawExcerpt;

  return redacted.status === 'ok'
    ? { ...common, status: 'ok' }
    : {
        ...common,
        status: 'invocation_error',
        errorCode: redacted.error.code,
        errorMessage: redacted.error.message,
      };
};

/** Lists every string and number below one JSON value. */
const jsonScalars = (value: JsonValue): string[] => {
  if (Array.isArray(value)) return value.flatMap(jsonScalars);

  if (isJsonObject(value)) return Object.values(value).flatMap(jsonScalars);

  // Only strings and numbers remain once null and booleans are excluded.
  return value === null || value === true || value === false ? [] : [String(value)];
};

/**
 * Lists the values that sensitive-name redaction replaces with the marker. Metrics score the
 * original output and can quote it in text (stderr, judge prompts, rationales), so text
 * evidence must treat these values as secrets too.
 */
const sensitiveFieldValues = (value: JsonValue): string[] => {
  if (Array.isArray(value)) return value.flatMap(sensitiveFieldValues);

  if (!isJsonObject(value)) return [];

  return Object.entries(value).flatMap(([key, entry]) =>
    isSensitiveFieldName(key) ? jsonScalars(entry) : sensitiveFieldValues(entry),
  );
};

/**
 * Redacts the text in a judge record and keeps the record's own field names. A bound value such as
 * `score` or `user` matches one of them, and a renamed field no longer fits the cached record. What
 * the provider answered has names of its own, so it is redacted like any other payload.
 */
const redactJudgeRecord = (record: JsonValue, secrets: readonly string[]): JsonValue => {
  if (isString(record)) return redactTransportText(record, secrets);

  if (isJsonArray(record)) return record.map((entry) => redactJudgeRecord(entry, secrets));

  if (!isJsonObject(record)) return record;

  return Object.fromEntries(
    Object.entries(record).map(([field, value]) => [
      field,
      field === 'rawResponse'
        ? redactProbeValue(value, secrets)
        : redactJudgeRecord(value, secrets),
    ]),
  );
};

/**
 * Redacts metric evidence while preserving identities and discriminants used by persistence.
 * Metrics score unredacted output and can echo it, so sensitive field names are redacted even
 * when no secret values are configured.
 */
const redactMetricEvaluation = (
  evaluation: StoredMetricEvaluation,
  secrets: readonly string[],
): StoredMetricEvaluation => {
  const evidence = {
    rationale:
      evaluation.rationale === undefined
        ? undefined
        : redactTransportText(evaluation.rationale, secrets),
    details:
      evaluation.details === undefined ? undefined : redactProbeValue(evaluation.details, secrets),
    judgeIo:
      evaluation.judgeIo === undefined ? undefined : redactJudgeRecord(evaluation.judgeIo, secrets),
  };

  if (evaluation.status === 'error') {
    return {
      ...evaluation,
      ...evidence,
      error: {
        ...evaluation.error,
        message: redactTransportText(evaluation.error.message, secrets),
      },
    };
  }

  return {
    ...evaluation,
    ...evidence,
    corrections: evaluation.corrections?.map(({ id, instruction }) => ({
      id: redactTransportText(id, secrets),
      instruction: redactTransportText(instruction, secrets),
    })),
  };
};

export {
  redactAgentRequest,
  redactCaseDefinition,
  redactAgentResponse,
  redactInvocation,
  redactJudgeRecord,
  redactMetricEvaluation,
  redactProbeValue,
  redactTrace,
  redactWarnings,
  sensitiveFieldValues,
  toStoredAttempt,
};
