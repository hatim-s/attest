import { SchemaDecodeError } from '@attest/contracts';
import { parseWithSchema, isNumber, isString } from '@attest/contracts';
import {
  traceSchema,
  type JsonValue,
  type Span,
  type SpanKind,
  type Trace,
} from '@attest/contracts';
import * as Schema from 'effect/Schema';

import { otlpExportSchema, type OtlpScopeSpans, type OtlpSpan } from './otlp-schema.js';
import { decodeAttributes, type AttributeValue } from './otlp-value.js';
import { TraceConversionError } from './trace-conversion-error.js';

type Attributes = Record<string, AttributeValue>;

/** Framework attribute names copied to their GenAI semantic-convention equivalents. */
const GEN_AI_ALIASES: ReadonlyArray<[source: string, target: string]> = [
  ['ai.toolCall.name', 'gen_ai.tool.name'],
  ['tool.name', 'gen_ai.tool.name'],
  ['ai.toolCall.id', 'gen_ai.tool.call.id'],
  ['ai.toolCall.args', 'gen_ai.tool.call.arguments'],
  ['tool.parameters', 'gen_ai.tool.call.arguments'],
  ['tool.arguments', 'gen_ai.tool.call.arguments'],
  ['tool.output', 'gen_ai.tool.call.result'],
  ['ai.toolCall.result', 'gen_ai.tool.call.result'],
  ['llm.model_name', 'gen_ai.request.model'],
  ['llm.token_count.prompt', 'gen_ai.usage.input_tokens'],
  ['llm.token_count.completion', 'gen_ai.usage.output_tokens'],
  ['llm.input_messages', 'gen_ai.input.messages'],
  ['llm.output_messages', 'gen_ai.output.messages'],
  ['ai.usage.inputTokens', 'gen_ai.usage.input_tokens'],
  ['ai.usage.outputTokens', 'gen_ai.usage.output_tokens'],
  ['tool_arguments', 'gen_ai.tool.call.arguments'],
  ['ai.model.id', 'gen_ai.request.model'],
  ['ai.usage.promptTokens', 'gen_ai.usage.input_tokens'],
  ['ai.usage.completionTokens', 'gen_ai.usage.output_tokens'],
];

/** Attribute names holding span input and output, in priority order. */
const INPUT_ATTRIBUTES = {
  tool: ['gen_ai.tool.call.arguments'],
  other: ['gen_ai.input.messages', 'input.value', 'inputs', 'ai.prompt'],
};

const OUTPUT_ATTRIBUTES = {
  tool: ['gen_ai.tool.call.result', 'output.value', 'outputs'],
  other: ['gen_ai.output.messages', 'output.value', 'outputs', 'ai.response.text'],
};

const formatIssues = (issues: SchemaDecodeError['issues']): string =>
  issues
    .map(({ message, path }) => {
      const location = path.reduce<string>(
        (current, segment) =>
          isNumber(segment) ? `${current}[${segment}]` : `${current}.${String(segment)}`,
        '',
      );

      return `${location.replace(/^\./, '')}: ${message}`;
    })
    .join('; ');

const jsonValueSchema = Schema.Json;

/** Decodes JSON-encoded attribute strings; anything else, including `1e999`, stays a string. */
const parseJsonAttribute = (value: AttributeValue): JsonValue => {
  if (!isString(value)) return value;
  let decoded: unknown;

  try {
    decoded = JSON.parse(value);
  } catch {
    return value;
  }

  const parsed = parseWithSchema(jsonValueSchema, decoded);

  return parsed.ok ? parsed.value : value;
};

const firstAttribute = (
  attributes: Attributes,
  names: readonly string[],
): AttributeValue | undefined =>
  names.map((name) => attributes[name]).find((value) => value !== undefined);

const normalizeGenAiAttributes = (attributes: Attributes) => {
  const normalized = { ...attributes };

  for (const [source, target] of GEN_AI_ALIASES) {
    if (normalized[target] === undefined && normalized[source] !== undefined) {
      normalized[target] = normalized[source];
    }
  }

  return normalized;
};

/** Maps common GenAI framework signals into Attest's intentionally small span-kind vocabulary. */
const inferSpanKind = (name: string, attributes: Attributes): SpanKind => {
  const frameworkKind = String(
    attributes['openinference.span.kind'] ?? attributes['langsmith.span.kind'] ?? '',
  ).toLowerCase();

  const operation = String(
    attributes['gen_ai.operation.name'] ?? attributes['ai.operationId'] ?? '',
  ).toLowerCase();

  const lowerName = name.toLowerCase();

  if (
    attributes['gen_ai.tool.name'] !== undefined ||
    frameworkKind === 'tool' ||
    operation.includes('toolcall') ||
    lowerName.includes('toolcall')
  ) {
    return 'tool';
  }

  if (['retriever', 'retrieval'].includes(frameworkKind) || lowerName.includes('retriev'))
    return 'retrieval';

  if (
    frameworkKind === 'llm' ||
    operation.includes('dogenerate') ||
    operation.includes('dostream') ||
    ['chat', 'text_completion', 'generate_content', 'completion'].includes(operation) ||
    lowerName.includes('llm')
  ) {
    return 'llm';
  }

  if (
    ['agent', 'chain'].includes(frameworkKind) ||
    operation.includes('agent') ||
    operation === 'ai.generatetext' ||
    operation === 'ai.streamtext' ||
    lowerName.includes('agent')
  ) {
    return 'agent';
  }

  return 'other';
};

const mapStatus = (status: OtlpSpan['status']): Span['status'] => {
  // OTLP STATUS_CODE_ERROR is 2; unset and ok both mean the span did not fail.
  if (status?.code !== 2 && status?.code !== '2') return { code: 'ok' };

  if (status?.message === undefined) return { code: 'error' };

  return { code: 'error', message: status.message };
};

type Warn = (message: string) => void;

/** Reports dropped source attributes at the object that owned them. */
const readAttributes = (
  owner: { attributes?: unknown; droppedAttributesCount?: number } | undefined,
  label: string,
  warn: Warn,
): Attributes => {
  const dropped = owner?.droppedAttributesCount ?? 0;

  if (dropped > 0) warn(`${label}: exporter dropped ${dropped} attributes.`);

  return decodeAttributes(owner?.attributes, (key) => {
    warn(
      key === undefined
        ? `${label}: skipped malformed attributes.`
        : `${label}: skipped malformed attribute ${JSON.stringify(key)}.`,
    );
  });
};

const convertEvents = (span: OtlpSpan, warn: Warn): Span['events'] => {
  const { events } = span;

  if (events === undefined || events.length === 0) return undefined;

  return events.map((source) => {
    const { name, timeUnixNano } = source;

    const attributes = readAttributes(
      source,
      `Span ${span.spanId} event ${JSON.stringify(name)}`,
      warn,
    );

    let event: NonNullable<Span['events']>[number] = {
      name,
      time: timeUnixNano,
    };

    if (Object.keys(attributes).length > 0) event = { ...event, attributes };

    return event;
  });
};

/** Converts one OTLP span, layering span attributes over inherited resource and scope ones. */
const convertSpan = (span: OtlpSpan, inherited: Attributes, warn: Warn): Span => {
  const attributes = normalizeGenAiAttributes({
    ...inherited,
    ...readAttributes(span, `Span ${span.spanId}`, warn),
  });

  const events = convertEvents(span, warn);
  const kind = inferSpanKind(span.name, attributes);
  const attributeGroup = kind === 'tool' ? 'tool' : 'other';
  const input = firstAttribute(attributes, INPUT_ATTRIBUTES[attributeGroup]);
  const output = firstAttribute(attributes, OUTPUT_ATTRIBUTES[attributeGroup]);

  let result: Span = {
    span_id: span.spanId,
    parent_span_id: span.parentSpanId,
    name: span.name,
    kind,
    start_time: span.startTimeUnixNano,
    end_time: span.endTimeUnixNano,
    status: mapStatus(span.status),
  };

  if (Object.keys(attributes).length > 0) result = { ...result, attributes };

  if (events !== undefined) result = { ...result, events };

  if (input !== undefined) result = { ...result, input: parseJsonAttribute(input) };

  if (output !== undefined) result = { ...result, output: parseJsonAttribute(output) };

  return result;
};

const scopeAttributes = (
  scopeSpans: OtlpScopeSpans,
  resourceAttributes: Attributes,
  warn: Warn,
) => {
  const scope = scopeSpans.scope;

  const inherited = {
    ...resourceAttributes,
    ...readAttributes(scope, `Scope ${JSON.stringify(scope?.name ?? '')}`, warn),
  };

  if (scopeSpans.scope?.name !== undefined) inherited['otel.scope.name'] = scopeSpans.scope.name;

  if (scopeSpans.scope?.version !== undefined) {
    inherited['otel.scope.version'] = scopeSpans.scope.version;
  }

  return inherited;
};

const toTrace = (traceId: string, spans: Span[]): Trace => {
  const parsed = parseWithSchema(traceSchema, { schema: 'attest.trace', trace_id: traceId, spans });

  if (!parsed.ok) {
    throw new TraceConversionError(
      'invalid_otlp_json',
      `Converted trace ${traceId} is invalid: ${formatIssues(parsed.error.issues)}`,
    );
  }

  return parsed.value;
};

/** Collects spans from each export before validation so JSONL fragments can share a trace ID. */
// BOUNDARY: External OTLP JSON is decoded by the OTLP schema before its fields are read.
const convertExports = (
  documents: Iterable<{ document: unknown; line?: number }>,
  warn: Warn,
): Trace[] => {
  const spansByTrace = new Map<string, Map<string, Span>>();

  for (const { document, line } of documents) {
    const parsed = parseWithSchema(otlpExportSchema, document);

    if (!parsed.ok) {
      const label = line === undefined ? 'OTLP JSON' : `OTLP JSON on line ${line}`;

      throw new TraceConversionError(
        'invalid_otlp_json',
        `${label} is invalid: ${formatIssues(parsed.error.issues)}`,
      );
    }

    for (const resource of parsed.value.resourceSpans) {
      const resourceAttributes = readAttributes(resource.resource, 'Resource', warn);

      for (const scope of resource.scopeSpans) {
        const inherited = scopeAttributes(scope, resourceAttributes, warn);

        for (const span of scope.spans) {
          const spans = spansByTrace.get(span.traceId) ?? new Map<string, Span>();

          if (spans.has(span.spanId))
            throw new TraceConversionError(
              'invalid_otlp_json',
              `Duplicate span id ${span.spanId} in trace ${span.traceId}${line === undefined ? '' : ` on line ${line}`}.`,
            );
          spans.set(span.spanId, convertSpan(span, inherited, warn));
          spansByTrace.set(span.traceId, spans);
        }
      }
    }
  }

  return [...spansByTrace].map(([traceId, spans]) => toTrace(traceId, [...spans.values()]));
};

/** Converts one OTLP/HTTP export into Attest traces grouped by trace ID. */
// BOUNDARY: The public converter accepts raw export JSON and validates it in convertExports.
const convertOtlpJson = (document: unknown, warn: Warn = () => {}): Trace[] =>
  convertExports([{ document }], warn);

/** Reads one export document or a collector file with one export per nonblank line. */
const convertOtlpText = (text: string, warn: Warn = () => {}): Trace[] => {
  let document: unknown;

  try {
    document = JSON.parse(text);
  } catch (cause) {
    if (!(cause instanceof SyntaxError)) throw cause;

    const documents = text.split(/\r?\n/u).flatMap((value, index) => {
      if (value.trim() === '') return [];
      const line = index + 1;

      try {
        const document: unknown = JSON.parse(value);

        return [{ document, line }];
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;

        throw new TraceConversionError(
          'invalid_otlp_json',
          `OTLP JSON is invalid on line ${line}: ${error.message}`,
        );
      }
    });

    return convertExports(documents, warn);
  }

  return convertOtlpJson(document, warn);
};

/**
 * Picks one trace from a converted export. An export with several trace ids needs an explicit
 * id, because guessing would attach the wrong trace to a case.
 */
const selectConvertedTrace = (traces: Trace[], traceId?: string): Trace => {
  if (traceId !== undefined) {
    const selected = traces.find((trace) => trace.trace_id === traceId.toLowerCase());

    if (selected === undefined) {
      throw new TraceConversionError(
        'trace_not_found',
        `Trace ${traceId} was not present in the OTLP export.`,
      );
    }

    return selected;
  }

  if (traces.length === 0) {
    throw new TraceConversionError('trace_not_found', 'OTLP export contains no traces.');
  }

  if (traces.length > 1) {
    throw new TraceConversionError(
      'ambiguous_trace_export',
      `OTLP export contains ${traces.length} traces (${traces.map(({ trace_id }) => trace_id).join(', ')}). Pass --trace-id to select one.`,
    );
  }

  return traces[0]!;
};

export { convertOtlpJson, convertOtlpText, selectConvertedTrace };
