import * as Struct from 'effect/Struct';
import * as Schema from 'effect/Schema';

import { mutationRequestSchema } from './envelope.js';
import { testCaseSchema } from '../../project/resources/case.js';
import {
  datasetImportMappingSchema,
  datasetResourceSchema,
} from '../../project/resources/dataset.js';
import { testResourceSchema } from '../../project/resources/test.js';
import { jsonPointerSchema, resourceIdSchema } from '../../project/shared.js';

/** Accepts an optional id at the authoring boundary so every input route can generate one. */
const authoringTestCaseSchema = Schema.Struct({
  ...Struct.omit(testCaseSchema.fields, ['id']),
  id: Schema.optional(resourceIdSchema),
});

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

const testAddRequestSchema = mutationRequestSchema('test.add', {
  test: testResourceSchema,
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

const testRenameRequestSchema = mutationRequestSchema('test.rename', {
  test_id: resourceIdSchema,
  new_id: resourceIdSchema,
});

const testRemoveRequestSchema = mutationRequestSchema('test.remove', {
  test_id: resourceIdSchema,
});

type CaseImportOptions = typeof caseImportOptionsSchema.Type;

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
  testRemoveRequestSchema,
  testRenameRequestSchema,
  type CaseImportOptions,
  type ImportConflictPolicy,
  type ImportDedupePolicy,
  type ImportFormat,
  type ImportSyncPolicy,
};
