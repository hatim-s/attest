import {
  isJsonArray,
  isJsonObject,
  isString,
  type AgentErrorResponse,
  type AgentRequest,
  type AgentResponse,
  type ContractWarning,
  type JsonValue,
  type RawExcerpt,
  type Span,
  type Trace,
} from '@attest/contracts';
import type { StoredAttempt, StoredMetricEvaluation } from '@attest/core';
import {
  AgentInvocationError,
  redactTransportText,
  type InvocationResult,
} from '@attest/executor/invoke';
import type { MetricContext } from '@attest/runtime';

import { REDACTED, isSensitiveFieldName } from '../../../internal/redaction.js';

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

/** Redacts a name an agent chose, keeping it readable when it only contains a very short secret. */
const redactName = (name: string, secrets: readonly string[]): string =>
  redactTransportText(name, secrets, { name: true });

/**
 * Redacts names that must stay distinct, such as object keys and span ids. Two names that redact
 * to the same text get a counter, so neither entry overwrites the other.
 */
const redactNames = (
  names: readonly string[],
  secrets: readonly string[],
): ReadonlyMap<string, string> => {
  const redacted = new Map(names.map((name) => [name, redactName(name, secrets)]));
  // Unchanged names keep their text, so a counter must never pick one of them.
  const taken = new Set(names.filter((name) => redacted.get(name) === name));

  for (const [name, text] of redacted) {
    if (text === name) continue;
    let unique = text;

    for (let count = 2; taken.has(unique); count += 1) unique = `${text} (${count})`;
    taken.add(unique);
    redacted.set(name, unique);
  }

  return redacted;
};

/** Redacts JSON payload values and sensitive named fields without claiming their original type. */
// BOUNDARY: Agent extensions and probe output are untrusted; recursively sanitize them to finite JSON values and redact secrets before reporting.
const redactProbeValue = (value: unknown, secrets: readonly string[]): JsonValue => {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;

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
      turns: request.story.turns.map(({ turn_id, input, output }) => ({
        turn_id,
        input: redactProbeValue(input, secrets),
        output: redactProbeValue(output, secrets),
      })),
      corrections: request.story.corrections?.map(({ id, instruction }) => ({
        id: redactTransportText(id, secrets),
        instruction: redactTransportText(instruction, secrets),
      })),
    };
  }

  return redacted;
};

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
    redacted.stderrExcerpt = redactTransportText(diagnostics.stderrExcerpt, secrets);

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
      : diagnostics.remoteJobId;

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
    text: redactTransportText(excerpt.text, secrets, { cutEnd: excerpt.truncated }),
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

/** Converts an invocation attempt into its durable, schema-safe redacted projection. */
const redactStoredAttempt = (
  attempt: InvocationResult['attempts'][number],
  secrets: readonly string[],
): StoredAttempt => {
  const redacted = redactAttempt(attempt, secrets);

  const common: Draft<StoredAttemptCommon> = {
    diagnostics: redacted.diagnostics,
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

/**
 * Replaces secret values in JSON text and keys but keeps fields that only have a sensitive name.
 * A model must still see `{ "token": "ok" }` to judge it; it never needs a bound credential.
 */
const redactSecretText = (value: JsonValue, secrets: readonly string[]): JsonValue => {
  if (isString(value)) return redactTransportText(value, secrets);

  if (isJsonArray(value)) return value.map((item) => redactSecretText(item, secrets));

  if (!isJsonObject(value)) return value;
  const names = redactNames(Object.keys(value), secrets);

  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      names.get(key) ?? REDACTED,
      redactSecretText(item, secrets),
    ]),
  );
};

/** Copies a metric context for a judge, whose prompt goes to a model provider. */
const redactJudgeContext = (context: MetricContext, secrets: readonly string[]): MetricContext => {
  const caseDefinition: Draft<MetricContext['caseDefinition']> = {
    ...context.caseDefinition,
    input: redactSecretText(context.caseDefinition.input, secrets),
  };

  if (caseDefinition.expected !== undefined)
    caseDefinition.expected = redactSecretText(caseDefinition.expected, secrets);

  const { execution } = context;
  const trace = execution.trace === null ? null : redactTrace(execution.trace, secrets);

  if (execution.outcome !== 'completed')
    return { caseDefinition, execution: { ...execution, trace } };

  return {
    caseDefinition,
    execution: {
      ...execution,
      output: redactSecretText(execution.output, secrets),
      story: execution.story && {
        ...execution.story,
        turns: execution.story.turns.map((turn) => ({
          ...turn,
          input: redactSecretText(turn.input, secrets),
          output: redactSecretText(turn.output, secrets),
        })),
      },
      trace,
    },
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
      evaluation.judgeIo === undefined ? undefined : redactProbeValue(evaluation.judgeIo, secrets),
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

  return { ...evaluation, ...evidence };
};

export {
  redactAgentRequest,
  redactAgentResponse,
  redactInvocation,
  redactInvocationDiagnostics,
  redactJudgeContext,
  redactMetricEvaluation,
  redactProbeValue,
  redactSecretText,
  redactStoredAttempt,
  redactTrace,
  redactWarnings,
  sensitiveFieldValues,
};
