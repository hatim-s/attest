import {
  portableProjectBundleSchema,
  PORTABLE_MAX_FILES,
  cloudRunRequestSchema,
  cloudQueueMessageSchema,
} from '../cloud/project-bundle.js';
import * as Schema from 'effect/Schema';
import * as SchemaRepresentation from 'effect/SchemaRepresentation';
import type * as JsonSchema from 'effect/JsonSchema';

import { canonicalJson } from '../internal/canonical-json.js';

import { agentRequestSchema, agentResponseSchema } from '../agent/protocol.js';
import { agentCompletionSchema } from '../agent/completion.js';
import { agentResourceSchema } from '../project/resources/agent.js';
import { testCaseSchema } from '../project/resources/case.js';
import {
  cliErrorCatalogSchema,
  cliEventSchema,
  cliHelpSchema,
  cliResultSchema,
} from '../cli/protocol.js';
import { changeResultSchema } from '../cli/change-result.js';
import { commandRequestSchema } from '../cli/command-request.js';
import { datasetResourceSchema } from '../project/resources/dataset.js';
import { evalCancelRequestSchema, evalCancelResultSchema } from '../eval/cancel.js';
import { evalEventSchema } from '../eval/event.js';
import { evalRunRequestSchema, evalRunSchema } from '../eval/run.js';
import { runComparisonSchema } from '../eval/run-comparison.js';
import { runDetailSchema } from '../eval/stored-run.js';
import { metricRequestSchema, metricResultSchema } from '../metric/protocol.js';
import { jsonlBridgeInputSchema, jsonlBridgeOutputSchema } from '../agent/jsonl-bridge.js';
import { metricResourceSchema } from '../project/resources/metric.js';
import { metricPresetSchema } from '../metric/presets.js';
import { metricTestFixtureSchema } from '../metric/test-fixture.js';
import { projectManifestSchema } from '../project/manifest.js';
import { testResourceSchema } from '../project/resources/test.js';
import { traceSchema } from '../trace/protocol.js';
import {
  webSocketCorrelatedMessageSchema,
  webSocketInvocationRequestSchema,
} from '../agent/websocket-contract.js';
import { webSocketAttemptEvidenceSchema } from '../agent/websocket-evidence.js';
import {
  AGENT_PROTOCOL,
  CLI_EVENT_SCHEMA_ID,
  CLI_RESULT_SCHEMA_ID,
  COMMAND_REQUEST_SCHEMA_ID,
  METRIC_PROTOCOL,
} from './identifiers.js';

type JsonSchemaFragment = JsonSchema.JsonSchema;

type ContractJsonSchemaDefinition = {
  /** The id its documents carry, when that differs from `tasdiq.` and the file name. */
  documentId?: string;
  schema: Schema.ConstraintDecoder<unknown>;
  /** Keywords overlaid on the generated schema, including a $comment for runtime-only rules. */
  invariants?: JsonSchemaFragment;
};

const runtimeOnly = (rules: string) => ({
  $comment: `Runtime-only invariants: ${rules}.`,
});

const traceRules = 'span end_time must not precede start_time, and span ids must be unique';

const assertionRules =
  'regex checks must compile, and threshold checks need at least one comparison';

/** Gives each published schema its own mutable branch definitions. */
const agentOutcomeBranches = () => [
  { required: ['output'], not: { required: ['error'] } },
  { required: ['error'], not: { required: ['output'] } },
];

const agentResponseRules = 'the agent response carries exactly one of output or error';

const selectionRules = (whole: 'available_cases' | 'total_cases') =>
  `selection counts satisfy selected_cases <= matched_cases <= ${whole}`;

const agentResourceRules = [
  'polling needs exactly one status URL source, ordered intervals, and disjoint terminal values',
  'sandbox destinations are unique after relative-path normalization',
  'HTTP body_encoding requires a body, and raw bodies are strings',
  'stream incremental output pointer and mode appear together',
  'WebSocket timeouts nest, pointers are distinct, and authorization headers use secret references',
  'callback triggers use POST or PUT without a body, and fetch templates use GET',
].join('; ');

const CONTRACT_JSON_SCHEMAS = new Map<string, ContractJsonSchemaDefinition>([
  [
    'project-bundle.json',
    {
      documentId: 'tasdiq.project-bundle.v1',
      schema: portableProjectBundleSchema,
      invariants: {
        ...runtimeOnly(
          `files and metric_builds contain no NUL and use at most 1 MiB per entry and 5 MiB total decoded UTF-8 bytes; each metric_builds key names a TypeScript metric script in files; portable URLs exclude credentials, HTTP request URLs exclude query strings, credential fields and process environments use environment references; project resource references, duplicate identities, and manifest parity follow projectResourcesSchema; ${agentResourceRules}; ${assertionRules}; source file parity and hashes require resolvePortableProject`,
        ),
        // Encoding erases the aggregate refinement when child schemas transform values.
        allOf: [{ properties: { files: { maxProperties: PORTABLE_MAX_FILES } } }],
      },
    },
  ],
  ['cloud-run-request.json', { schema: cloudRunRequestSchema }],
  ['cloud-queue-message.json', { schema: cloudQueueMessageSchema }],
  ['agent-request.json', { documentId: AGENT_PROTOCOL, schema: agentRequestSchema }],
  [
    'agent-response.json',
    {
      documentId: AGENT_PROTOCOL,
      schema: agentResponseSchema,
      invariants: {
        additionalProperties: true,
        oneOf: agentOutcomeBranches(),
      },
    },
  ],
  [
    'agent-completion.json',
    {
      schema: agentCompletionSchema,
      invariants: {
        oneOf: agentOutcomeBranches(),
        not: { required: ['trace', 'trace_ref'] },
      },
    },
  ],
  ['trace.json', { schema: traceSchema, invariants: runtimeOnly(traceRules) }],
  [
    'metric-request.json',
    {
      documentId: METRIC_PROTOCOL,
      schema: metricRequestSchema,
      invariants: runtimeOnly(traceRules),
    },
  ],
  ['metric-result.json', { schema: metricResultSchema }],
  [
    'project.json',
    {
      schema: projectManifestSchema,
      invariants: runtimeOnly(
        'resource paths must be canonical for their id, and resource ids must be unique per type',
      ),
    },
  ],
  ['agent.json', { schema: agentResourceSchema, invariants: runtimeOnly(agentResourceRules) }],
  [
    'test.json',
    {
      schema: testResourceSchema,
      invariants: runtimeOnly(
        'agent, metric, and dataset references and resolved case ids are checked when the project loads',
      ),
    },
  ],
  [
    'case.json',
    {
      schema: testCaseSchema,
      invariants: {
        ...runtimeOnly('edit ids must be unique and cannot use create'),
        if: { required: ['story'] },
        then: { required: ['expected'], properties: { input: { type: 'string', minLength: 1 } } },
      },
    },
  ],
  ['dataset.json', { schema: datasetResourceSchema }],
  ['metric.json', { schema: metricResourceSchema, invariants: runtimeOnly(assertionRules) }],
  ['metric-preset.json', { schema: metricPresetSchema, invariants: runtimeOnly(assertionRules) }],
  [
    'metric-test-fixture.json',
    { schema: metricTestFixtureSchema, invariants: runtimeOnly(traceRules) },
  ],
  [
    'command-request.json',
    {
      schema: commandRequestSchema,
      invariants: runtimeOnly(`${agentResourceRules}; ${assertionRules}`),
    },
  ],
  [
    'eval-run-request.json',
    { documentId: COMMAND_REQUEST_SCHEMA_ID, schema: evalRunRequestSchema },
  ],
  [
    'eval-run.json',
    {
      schema: evalRunSchema,
      invariants: runtimeOnly(
        `${selectionRules('total_cases')}, and selection.selected_cases equals the selected case count`,
      ),
    },
  ],
  [
    'eval-event.json',
    {
      documentId: CLI_EVENT_SCHEMA_ID,
      schema: evalEventSchema,
      invariants: runtimeOnly(
        `${selectionRules('available_cases')}; sequencing across a stream is checked by the stream parser`,
      ),
    },
  ],
  [
    'eval-cancel-request.json',
    { documentId: COMMAND_REQUEST_SCHEMA_ID, schema: evalCancelRequestSchema },
  ],
  ['eval-cancel-result.json', { documentId: CLI_RESULT_SCHEMA_ID, schema: evalCancelResultSchema }],
  ['run-detail.json', { schema: runDetailSchema }],
  ['run-comparison.json', { schema: runComparisonSchema }],
  ['change-result.json', { schema: changeResultSchema }],
  ['cli-result.json', { schema: cliResultSchema }],
  ['cli-event.json', { schema: cliEventSchema }],
  ['cli-help.json', { schema: cliHelpSchema, invariants: runtimeOnly(assertionRules) }],
  ['cli-errors.json', { schema: cliErrorCatalogSchema }],
  ['jsonl-bridge-input.json', { schema: jsonlBridgeInputSchema }],
  [
    'jsonl-bridge-output.json',
    { schema: jsonlBridgeOutputSchema, invariants: runtimeOnly(agentResponseRules) },
  ],
  ['websocket-request.json', { schema: webSocketInvocationRequestSchema }],
  ['websocket-message.json', { schema: webSocketCorrelatedMessageSchema }],
  [
    'websocket-evidence.json',
    {
      schema: webSocketAttemptEvidenceSchema,
      invariants: runtimeOnly('a truncated excerpt carries the sha256 of the full payload'),
    },
  ],
]);

/** Excludes JavaScript undefined from JSON without turning optional values into nullable values. */
const jsonWireDocument = (schema: Schema.Constraint): SchemaRepresentation.Document => {
  const document = Schema.toRepresentation(Schema.toEncoded(schema));

  const visit = (
    node: SchemaRepresentation.Representation,
  ): SchemaRepresentation.Representation => {
    switch (node._tag) {
      case 'Undefined':
      case 'Void':
        return { ...node, _tag: 'Never' };
      case 'Union':
        return { ...node, types: node.types.map(visit) };
      case 'Suspend':
        return { ...node, thunk: visit(node.thunk) };
      case 'Arrays':
        return {
          ...node,
          elements: node.elements.map((element) => ({ ...element, type: visit(element.type) })),
          rest: node.rest.map(visit),
        };
      case 'Objects':
        return {
          ...node,
          propertySignatures: node.propertySignatures.map((property) => ({
            ...property,
            type: visit(property.type),
          })),
          indexSignatures: node.indexSignatures.map((index) => ({
            parameter: visit(index.parameter),
            type: visit(index.type),
          })),
        };
      default:
        return node;
    }
  };

  return {
    representation: visit(document.representation),
    references: Object.fromEntries(
      Object.entries(document.references).map(([key, value]) => [key, visit(value)]),
    ),
  };
};

/** Serializes one registered contract as deterministic Draft 2020-12 JSON Schema. */
const serializeContractSchema = (fileName: string): string => {
  const definition = CONTRACT_JSON_SCHEMAS.get(fileName);

  if (definition === undefined) {
    throw new Error(`Unknown contract JSON Schema file: ${fileName}`);
  }

  const document = SchemaRepresentation.toJsonSchemaDocument(jsonWireDocument(definition.schema), {
    onExcessProperty: 'error',
  });

  const generated = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    ...document.schema,
    $defs: document.definitions,
  };

  const merged = { ...generated, ...definition.invariants };

  return `${canonicalJson(merged, 2)}\n`;
};

export { CONTRACT_JSON_SCHEMAS, serializeContractSchema };
