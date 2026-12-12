import * as Schema from 'effect/Schema';

import { caseFolderSchema, isString, resourceIdSchema } from '../shared.js';

/** Overrides one attached metric for a particular case without copying its definition. */
const caseMetricOverrideSchema = Schema.Struct({
  metric_id: resourceIdSchema,
  enabled: Schema.optional(Schema.Boolean),
  threshold: Schema.optional(Schema.Finite.check(Schema.isFinite())),
});

const storyEditSchema = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/\S/u)),
  input: Schema.NonEmptyString,
  expected: Schema.Json,
});

const storySchema = Schema.Struct({
  edits: Schema.Array(storyEditSchema).check(Schema.isMinLength(1)),
}).check(
  Schema.makeFilter(
    ({ edits }) =>
      new Set(['create', ...edits.map(({ id }) => id)]).size === edits.length + 1 ||
      'edit ids must be unique and cannot use create',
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

const checkCreate = Schema.makeFilter(
  (value: Schema.Struct.Type<typeof caseFields>) =>
    value.story === undefined ||
    (isString(value.input) && value.input.length > 0 && value.expected !== undefined) ||
    'a story requires a nonempty create prompt and expected value',
);

const testCaseSchema = Schema.Struct({ id: resourceIdSchema, ...caseFields })
  .check(checkCreate)
  .annotate({ identifier: 'TestCase' });

/** Import and authoring can derive an id after validating the same case fields. */
const authoringTestCaseSchema = Schema.Struct({
  ...caseFields,
  id: Schema.optional(resourceIdSchema),
}).check(checkCreate);

type CaseMetricOverride = typeof caseMetricOverrideSchema.Type;

type TestCase = typeof testCaseSchema.Type;

export {
  authoringTestCaseSchema,
  caseMetricOverrideSchema,
  testCaseSchema,
  type CaseMetricOverride,
  type TestCase,
};
