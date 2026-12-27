import { nonnegativeIntegerSchema } from '../../schema/scalars.js';
import * as Schema from 'effect/Schema';

import { testCaseSchema } from './case.js';
import { executionDefaultsSchema, resourceIdSchema } from '../shared.js';
import { TEST_RESOURCE_SCHEMA_ID } from '../../schema/identifiers.js';

/** References one reusable dataset and an optional all-tags attachment filter. */
const datasetAttachmentSchema = Schema.Struct({
  dataset_id: resourceIdSchema,
  tags: Schema.optional(Schema.Array(Schema.NonEmptyString)),
});

/** Attaches a reusable metric with an optional test-level pass threshold. */
const testMetricReferenceSchema = Schema.Struct({
  metric_id: resourceIdSchema,
  threshold: Schema.optional(Schema.Finite.check(Schema.isFinite())),
});

/** Defines optional gates applied after every selected case has settled. */
const testPassGateSchema = Schema.Struct({
  minimum_pass_rate: Schema.optional(
    Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)).check(Schema.isLessThanOrEqualTo(1)),
  ),
  maximum_failed_cases: Schema.optional(nonnegativeIntegerSchema),
  require_all_metrics: Schema.optional(Schema.Boolean),
});

const writerAgentSchema = Schema.Struct({ agent_id: resourceIdSchema });

/** Describes a writer identity in evidence, including an alpha run's unsupported provider. */
const turnWriterReferenceSchema = Schema.Union([
  writerAgentSchema,
  Schema.Struct({ model: Schema.NonEmptyString }),
]);

/** Selects a writer resource or a provider-qualified model for generated turns. */
const turnWriterSchema = Schema.Union([
  writerAgentSchema,
  Schema.Struct({
    model: Schema.String.check(
      Schema.isPattern(/^(?:anthropic|openai)\/\S+$/u, {
        message: 'use anthropic/<model> or openai/<model>',
      }),
    ),
  }),
]);

type TurnWriter = typeof turnWriterSchema.Type;

/** Encodes one canonical test resource and its direct case definitions. */
const testResourceSchema = Schema.Struct({
  schema: Schema.Literal(TEST_RESOURCE_SCHEMA_ID),
  id: resourceIdSchema,
  name: Schema.NonEmptyString,
  agent_id: resourceIdSchema,
  turn_writer: Schema.optional(turnWriterSchema),
  cases: Schema.Array(testCaseSchema),
  datasets: Schema.Array(datasetAttachmentSchema),
  metrics: Schema.Array(testMetricReferenceSchema),
  defaults: Schema.optional(executionDefaultsSchema),
  pass_gate: Schema.optional(testPassGateSchema),
}).annotate({ identifier: 'TestResource' });

type TestResource = typeof testResourceSchema.Type;

export {
  datasetAttachmentSchema,
  testMetricReferenceSchema,
  testPassGateSchema,
  testResourceSchema,
  turnWriterSchema,
  turnWriterReferenceSchema,
  type TurnWriter,
  type TestResource,
};
