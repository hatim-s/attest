import * as Schema from 'effect/Schema';

import { caseFolderSchema, resourceIdSchema } from '../shared.js';

/** Overrides one attached metric for a particular case without copying its definition. */
const caseMetricOverrideSchema = Schema.Struct({
  metric_id: resourceIdSchema,
  enabled: Schema.optional(Schema.Boolean),
  threshold: Schema.optional(Schema.Finite.check(Schema.isFinite())),
});

const nonblank = Schema.String.check(Schema.isPattern(/\S/u));

const turnFields = {
  id: nonblank,
  expected: Schema.optional(Schema.Json),
  metric_overrides: Schema.optional(Schema.Array(caseMetricOverrideSchema)),
};

const authoredTurnSchema = Schema.Union([
  Schema.Struct({ ...turnFields, input: Schema.Json }),
  Schema.Struct({ ...turnFields, generate: nonblank }),
]);

const storySchema = Schema.Struct({
  turns: Schema.Array(authoredTurnSchema).check(Schema.isMinLength(1)).annotateKey({
    messageMissingKey:
      'Provide story.turns with at least one turn containing id and either input or generate.',
  }),
}).check(
  Schema.makeFilter(
    ({ turns }) =>
      new Set(['first', ...turns.map(({ id }) => id)]).size === turns.length + 1 ||
      'turn ids must be unique and cannot use first',
  ),
);

/** Encodes the logical case shape shared by direct cases and dataset JSONL rows. */
const caseFields = {
  story: Schema.optional(storySchema),
  input: Schema.Json,
  expected: Schema.optional(Schema.Json),
  params: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
  tags: Schema.optional(Schema.Array(Schema.NonEmptyString)),
  folder: Schema.optional(caseFolderSchema),
  metric_overrides: Schema.optional(Schema.Array(caseMetricOverrideSchema)),
};

const testCaseSchema = Schema.Struct({ id: resourceIdSchema, ...caseFields }).annotate({
  identifier: 'TestCase',
});

/** Import and authoring can derive an id after validating the same case fields. */
const authoringTestCaseSchema = Schema.Struct({
  ...caseFields,
  id: Schema.optional(resourceIdSchema),
});

type CaseMetricOverride = typeof caseMetricOverrideSchema.Type;

type TestCase = typeof testCaseSchema.Type;

export {
  authoringTestCaseSchema,
  caseMetricOverrideSchema,
  testCaseSchema,
  type CaseMetricOverride,
  type TestCase,
};
