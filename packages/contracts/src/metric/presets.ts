import * as Schema from 'effect/Schema';

import { metricResourceSchema } from '../project/resources/metric.js';
import { METRIC_PRESET_SCHEMA_ID } from '../schema/identifiers.js';

const metricPresetIdSchema = Schema.Literals([
  'output-equals',
  'output-contains',
  'output-schema',
  'judge-rubric',
  'command',
  'http',
  'tool-called',
  'tool-order',
  'no-tool-errors',
  'trace-span',
]);

/** Encodes one stable, inspectable starting point used by metric authoring wizards. */
const metricPresetSchema = Schema.Struct({
  schema: Schema.Literal(METRIC_PRESET_SCHEMA_ID),
  id: metricPresetIdSchema,
  name: Schema.NonEmptyString,
  description: Schema.NonEmptyString,
  required_inputs: Schema.Array(Schema.NonEmptyString),
  configurable_fields: Schema.Array(Schema.NonEmptyString),
  definition: metricResourceSchema.fields.definition,
});

type MetricPreset = typeof metricPresetSchema.Type;

type MetricPresetId = typeof metricPresetIdSchema.Type;

/** Built-in metric starting points shown by `attest metric add`. */
const METRIC_PRESETS = [
  {
    schema: METRIC_PRESET_SCHEMA_ID,
    id: 'output-equals',
    name: 'Output equals',
    description:
      'Compare output with the case expected value by default, or a chosen value or path.',
    required_inputs: [],
    configurable_fields: ['path', 'value', 'value_from'],
    definition: {
      kind: 'assertion',
      assertions: [{ equals: { path: '$.output', value_from: '$.expected' } }],
    },
  },
  {
    schema: METRIC_PRESET_SCHEMA_ID,
    id: 'output-contains',
    name: 'Output contains',
    description:
      'Require output to contain the case expected value by default, or a chosen value or path.',
    required_inputs: [],
    configurable_fields: ['path', 'value', 'value_from'],
    definition: {
      kind: 'assertion',
      assertions: [{ contains: { path: '$.output', value_from: '$.expected' } }],
    },
  },
  {
    schema: METRIC_PRESET_SCHEMA_ID,
    id: 'output-schema',
    name: 'Output schema',
    description: 'Validate output against an authored Draft 2020-12 JSON Schema.',
    required_inputs: ['json_schema'],
    configurable_fields: ['path'],
    definition: {
      kind: 'assertion',
      assertions: [{ json_schema: { path: '$.output', schema: { type: 'object' } } }],
    },
  },
  {
    schema: METRIC_PRESET_SCHEMA_ID,
    id: 'judge-rubric',
    name: 'Judge rubric',
    description:
      'Score a local fixture later with a provider/model identifier and explicit rubric.',
    required_inputs: ['model', 'rubric'],
    configurable_fields: ['threshold'],
    definition: {
      kind: 'judge',
      model: 'provider/model',
      rubric: 'Score the output against the expected behavior.',
      threshold: 0.8,
    },
  },
  {
    schema: METRIC_PRESET_SCHEMA_ID,
    id: 'command',
    name: 'Command metric',
    description: 'Run a trusted local argv array using the native metric envelope.',
    required_inputs: ['argv'],
    configurable_fields: ['cwd', 'env', 'timeout_ms'],
    definition: {
      kind: 'exec',
      argv: ['node', './metrics/metric.mjs'],
      timeout_ms: 30_000,
    },
  },
  {
    schema: METRIC_PRESET_SCHEMA_ID,
    id: 'http',
    name: 'HTTP metric',
    description:
      'Describe a trusted HTTP metric and normalized result extraction without executing it.',
    required_inputs: ['url'],
    configurable_fields: ['method', 'headers', 'query', 'body', 'extraction', 'timeout_ms'],
    definition: {
      kind: 'http',
      request: { method: 'POST', url: 'https://example.invalid/metric' },
      extraction: { score_pointer: '/score', pass_pointer: '/pass' },
      timeout_ms: 30_000,
    },
  },
  {
    schema: METRIC_PRESET_SCHEMA_ID,
    id: 'tool-called',
    name: 'Tool called',
    description: 'Require matching tool calls, optionally including status, count, and arguments.',
    required_inputs: ['tool_name'],
    configurable_fields: ['status', 'count', 'arguments'],
    definition: {
      kind: 'assertion',
      assertions: [{ tool_calls: { name: 'tool-name', count: 1 } }],
    },
  },
  {
    schema: METRIC_PRESET_SCHEMA_ID,
    id: 'tool-order',
    name: 'Tool order',
    description: 'Require tool-call names to appear in one chronological order.',
    required_inputs: ['tool_order'],
    configurable_fields: [],
    definition: {
      kind: 'assertion',
      assertions: [{ tool_calls: { order: ['first-tool', 'second-tool'] } }],
    },
  },
  {
    schema: METRIC_PRESET_SCHEMA_ID,
    id: 'no-tool-errors',
    name: 'No tool errors',
    description: 'Reject traces containing failed tool spans.',
    required_inputs: [],
    configurable_fields: [],
    definition: {
      kind: 'assertion',
      assertions: [{ spans: { filter: { kind: 'tool', status: 'error' }, count: 0 } }],
    },
  },
  {
    schema: METRIC_PRESET_SCHEMA_ID,
    id: 'trace-span',
    name: 'Trace span',
    description:
      'Require a trace-capable fixture with spans matching stable fields, attributes, count, or order.',
    required_inputs: [],
    configurable_fields: ['filter', 'count', 'order'],
    definition: {
      kind: 'assertion',
      assertions: [{ spans: { filter: { kind: 'other' }, count: 1 } }],
    },
  },
] satisfies MetricPreset[];

/** True for a preset that works as it is, because it compares the output with the expected value. */
const comparesWithExpected = ({ definition, required_inputs: inputs }: MetricPreset): boolean =>
  inputs.length === 0 &&
  definition.kind === 'assertion' &&
  definition.assertions.some((check) => {
    if (!('equals' in check) && !('contains' in check)) return false;
    const operand = 'equals' in check ? check.equals : check.contains;

    return 'value_from' in operand && operand.value_from === '$.expected';
  });

export {
  METRIC_PRESETS,
  comparesWithExpected,
  metricPresetIdSchema,
  metricPresetSchema,
  type MetricPreset,
  type MetricPresetId,
};
