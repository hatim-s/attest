import * as Struct from 'effect/Struct';
import * as Schema from 'effect/Schema';

import { mutationRequestSchema } from './envelope.js';
import { authoringTestCaseSchema } from '../../project/resources/case.js';
import {
  datasetImportMappingSchema,
  datasetResourceSchema,
} from '../../project/resources/dataset.js';
import { testResourceSchema, turnWriterSchema } from '../../project/resources/test.js';
import { jsonPointerSchema, resourceIdSchema } from '../../project/shared.js';

const importFormatSchema = Schema.Literals(['csv', 'json', 'jsonl']);

const importDedupePolicySchema = Schema.Literals(['id', 'key', 'content']);

const importConflictPolicySchema = Schema.Literals(['error', 'skip', 'update']);

const importSyncPolicySchema = Schema.Literals(['append', 'upsert']);

/** Encodes the complete deterministic CSV/JSON/JSONL import policy shared by case and dataset imports. */
const caseImportOptionsSchema = Schema.Struct({
  format: Schema.optional(importFormatSchema),
  mapping: Schema.optional(Schema.Array(datasetImportMappingSchema)),
  parse_json: Schema.optional(Schema.Array(Schema.NonEmptyString)),
  records_pointer: Schema.optional(jsonPointerSchema),
  key: Schema.optional(Schema.NonEmptyString),
  dedupe: Schema.optional(importDedupePolicySchema),
  on_conflict: Schema.optional(importConflictPolicySchema),
  sync: Schema.optional(importSyncPolicySchema),
});

/** The metric presets that need nothing but the expected value of each case. */
const testCheckSchema = Schema.Literals(['output-equals', 'output-contains']);

/** Adds a test and, in the same transaction, the cases and the metric that it needs to run. */
const testAddRequestSchema = mutationRequestSchema('test.add', {
  test: testResourceSchema,
  case_import: Schema.optional(
    Schema.Struct({ source: Schema.NonEmptyString, import: caseImportOptionsSchema }),
  ),
  check: Schema.optional(testCheckSchema),
});

const testCaseAddRequestSchema = mutationRequestSchema('test.case.add', {
  test_id: resourceIdSchema,
  case: authoringTestCaseSchema,
});

const testCaseImportRequestSchema = mutationRequestSchema('test.case.import', {
  test_id: resourceIdSchema,
  source: Schema.NonEmptyString,
  import: caseImportOptionsSchema,
});

const testCaseRenameRequestSchema = mutationRequestSchema('test.case.rename', {
  test_id: resourceIdSchema,
  case_id: resourceIdSchema,
  new_id: resourceIdSchema,
});

const testCaseRemoveRequestSchema = mutationRequestSchema('test.case.remove', {
  test_id: resourceIdSchema,
  case_id: resourceIdSchema,
});

/** Accepts only the empty native dataset shape that `test dataset add` can author. */
const testDatasetAddResourceSchema = Schema.Struct({
  ...Struct.omit(datasetResourceSchema.fields, ['case_count', 'provenance']),
  case_count: Schema.Literal(0),
});

const testDatasetAddRequestSchema = mutationRequestSchema('test.dataset.add', {
  test_id: resourceIdSchema,
  dataset: testDatasetAddResourceSchema,
});

const testDatasetImportRequestSchema = mutationRequestSchema('test.dataset.import', {
  test_id: resourceIdSchema,
  source: Schema.NonEmptyString,
  as: resourceIdSchema,
  name: Schema.optional(Schema.NonEmptyString),
  import: caseImportOptionsSchema,
});

const testDatasetAttachRequestSchema = mutationRequestSchema('test.dataset.attach', {
  test_id: resourceIdSchema,
  dataset_id: resourceIdSchema,
  tags: Schema.optional(Schema.Array(Schema.NonEmptyString)),
});

const testDatasetDetachRequestSchema = mutationRequestSchema('test.dataset.detach', {
  test_id: resourceIdSchema,
  dataset_id: resourceIdSchema,
});

const testDatasetRenameRequestSchema = mutationRequestSchema('test.dataset.rename', {
  dataset_id: resourceIdSchema,
  new_id: resourceIdSchema,
});

const testDatasetRemoveRequestSchema = mutationRequestSchema('test.dataset.remove', {
  dataset_id: resourceIdSchema,
});

const testMetricAttachRequestSchema = mutationRequestSchema('test.metric.attach', {
  test_id: resourceIdSchema,
  metric_id: resourceIdSchema,
  threshold: Schema.optional(Schema.Finite.check(Schema.isFinite())),
});

const testMetricDetachRequestSchema = mutationRequestSchema('test.metric.detach', {
  test_id: resourceIdSchema,
  metric_id: resourceIdSchema,
});

const testEditRequestSchema = mutationRequestSchema('test.edit', {
  test_id: resourceIdSchema,
  turn_writer: turnWriterSchema,
});

const testRenameRequestSchema = mutationRequestSchema('test.rename', {
  test_id: resourceIdSchema,
  new_id: resourceIdSchema,
});

const testRemoveRequestSchema = mutationRequestSchema('test.remove', {
  test_id: resourceIdSchema,
});

type CaseImportOptions = typeof caseImportOptionsSchema.Type;

type TestCheck = typeof testCheckSchema.Type;

type ImportFormat = typeof importFormatSchema.Type;

type ImportDedupePolicy = typeof importDedupePolicySchema.Type;

type ImportConflictPolicy = typeof importConflictPolicySchema.Type;

type ImportSyncPolicy = typeof importSyncPolicySchema.Type;

export {
  caseImportOptionsSchema,
  importConflictPolicySchema,
  importDedupePolicySchema,
  importFormatSchema,
  importSyncPolicySchema,
  testAddRequestSchema,
  testCaseAddRequestSchema,
  testCheckSchema,
  testCaseImportRequestSchema,
  testCaseRemoveRequestSchema,
  testCaseRenameRequestSchema,
  testDatasetAddRequestSchema,
  testDatasetAttachRequestSchema,
  testDatasetDetachRequestSchema,
  testDatasetImportRequestSchema,
  testDatasetRemoveRequestSchema,
  testDatasetRenameRequestSchema,
  testMetricAttachRequestSchema,
  testMetricDetachRequestSchema,
  testEditRequestSchema,
  testRemoveRequestSchema,
  testRenameRequestSchema,
  type CaseImportOptions,
  type TestCheck,
  type ImportConflictPolicy,
  type ImportDedupePolicy,
  type ImportFormat,
  type ImportSyncPolicy,
};
