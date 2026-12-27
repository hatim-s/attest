import * as Schema from 'effect/Schema';

import {
  jsonValueSchema,
  projectIdSchema,
  resourceIdSchema,
  sha256Schema,
} from '../project/shared.js';
import { nonnegativeIntegerSchema, positiveIntegerSchema } from '../schema/scalars.js';
import { importDedupePolicySchema, importFormatSchema } from './command-request/test.js';

const authoredResourceTypeSchema = Schema.Literals(['agent', 'dataset', 'metric', 'test']);

/** Names what a command changed. A case id is only unique inside its test. */
const changedResourceSchema = Schema.Union([
  Schema.Struct({ type: Schema.Literal('project'), id: projectIdSchema }),
  Schema.Struct({ type: authoredResourceTypeSchema, id: resourceIdSchema }),
  Schema.Struct({ type: Schema.Literal('case'), test_id: resourceIdSchema, id: resourceIdSchema }),
]);

/** One changed field by JSON pointer. It never holds the authored value. */
const fieldChangeSchema = Schema.Struct({
  change: Schema.Literals(['add', 'remove', 'update']),
  path: Schema.String,
});

const resourceReferenceSchema = Schema.Struct({
  type: Schema.Literals(['agent', 'dataset', 'metric']),
  id: resourceIdSchema,
  path: Schema.NonEmptyString,
});

/** What happened to one resource of the project. */
const semanticOperationSchema = Schema.Struct({
  op: Schema.Literals(['add', 'attach', 'detach', 'remove', 'rename', 'update']),
  resource: Schema.Struct({
    type: Schema.Literals(['agent', 'dataset', 'metric', 'project', 'test']),
    id: Schema.NonEmptyString,
  }),
  previous_id: Schema.optional(resourceIdSchema),
  changes: Schema.Array(fieldChangeSchema),
  references_added: Schema.Array(resourceReferenceSchema),
  references_removed: Schema.Array(resourceReferenceSchema),
  old_content_hash: Schema.optional(sha256Schema),
  new_content_hash: Schema.optional(sha256Schema),
});

/** What an import did with each case it read. `preview` holds types in place of values. */
const importSummarySchema = Schema.Struct({
  format: importFormatSchema,
  counts: Schema.Struct({
    read: nonnegativeIntegerSchema,
    inserted: nonnegativeIntegerSchema,
    updated: nonnegativeIntegerSchema,
    skipped: nonnegativeIntegerSchema,
  }),
  decisions: Schema.Array(
    Schema.Struct({
      action: Schema.Literals(['insert', 'skip', 'update']),
      case_id: resourceIdSchema,
      matched_by: Schema.optional(importDedupePolicySchema),
      line: Schema.optional(positiveIntegerSchema),
      row: Schema.optional(positiveIntegerSchema),
    }),
  ),
  preview: Schema.Array(Schema.Record(Schema.String, jsonValueSchema)),
  source_content_hash: sha256Schema,
});

/** The change a shared dataset import showed before it was confirmed. */
const sharedDatasetPreviewSchema = Schema.Struct({
  affected_test_ids: Schema.Array(resourceIdSchema),
  import: Schema.NullOr(importSummarySchema),
  operations: Schema.Array(semanticOperationSchema),
  project_hash_before: sha256Schema,
  project_hash_after: sha256Schema,
});

/** The `result` of every command that changes authored files, dry runs included. */
const changeResultSchema = Schema.Struct({
  committed: Schema.Boolean,
  dry_run: Schema.Boolean,
  resource: changedResourceSchema,
  operations: Schema.Array(semanticOperationSchema),
  /** The command that moves the project closer to a passing eval. Absent on a dry run. */
  next_command: Schema.optional(Schema.NonEmptyString),
  notes: Schema.optional(Schema.Array(Schema.NonEmptyString)),
  /** The added definition with its secrets redacted. */
  definition_preview: Schema.optional(jsonValueSchema),
  affected_test_ids: Schema.optional(Schema.Array(resourceIdSchema)),
  import: Schema.optional(importSummarySchema),
  shared_dataset_preview: Schema.optional(sharedDatasetPreviewSchema),
  // Only `project sync` compares the manifest with the files on disk.
  sync_preview: Schema.optional(
    Schema.Struct({ manifest_hash_before: sha256Schema, authored_project_hash: sha256Schema }),
  ),
  // Only `project init` creates a project.
  project: Schema.optional(
    Schema.Struct({
      project_id: projectIdSchema,
      name: Schema.NonEmptyString,
      root: Schema.NonEmptyString,
    }),
  ),
});

type ChangeResult = typeof changeResultSchema.Type;

type ChangedResource = typeof changedResourceSchema.Type;

type FieldChange = typeof fieldChangeSchema.Type;

type ImportSummary = typeof importSummarySchema.Type;

type ResourceReference = typeof resourceReferenceSchema.Type;

type SemanticOperation = typeof semanticOperationSchema.Type;

export {
  changeResultSchema,
  type ChangeResult,
  type ChangedResource,
  type FieldChange,
  type ImportSummary,
  type ResourceReference,
  type SemanticOperation,
};
