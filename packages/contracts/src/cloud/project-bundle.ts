import * as Schema from 'effect/Schema';

import { refinePortableCredentials } from './portable-credentials.js';

import { projectResourcesSchema } from '../project/resources-snapshot.js';
import { evalRunRequestSchema } from '../eval/run.js';

const PORTABLE_MAX_FILES = 100;

const PORTABLE_MAX_FILE_BYTES = 1_048_576;

const PORTABLE_MAX_TOTAL_FILE_BYTES = 5_242_880;

/** Caps the complete serialized HTTP upload request, including its revision envelope. */
const PORTABLE_MAX_UPLOAD_BYTES = 5_242_880;

const portableFilePathSchema = Schema.String.check(Schema.isMaxLength(240)).check(
  Schema.isPattern(
    /^(?:tasdiq\.project\.json|tasdiq\/(?!.*(?:^|\/)\.)[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*\/[a-zA-Z0-9_-]+\.(?:meta\.json|json|jsonl|ts|js|mjs|txt|py))$/u,
    { message: 'must be a canonical authored resource or metric source path below tasdiq/' },
  ),
);

const utf8Bytes = (value: string): number => new TextEncoder().encode(value).byteLength;

const portableFileTextSchema = Schema.String.check(
  Schema.makeFilter((value) =>
    !value.includes('\0') && utf8Bytes(value) <= PORTABLE_MAX_FILE_BYTES
      ? undefined
      : `must be UTF-8 text without NUL bytes and at most ${PORTABLE_MAX_FILE_BYTES / 1024 ** 2} MiB`,
  ),
);

/**
 * Carries existing authored resources and their UTF-8 source files across hosts. `metric_builds`
 * holds the bundled JavaScript of each metric script that imports a helper or a package, keyed by
 * the script's path in `files`. A host runs the build instead of the script. The field is absent
 * when no script needs one, so those bundles keep the content hash they always had.
 */
const portableProjectBundleSchema = Schema.Struct({
  schema: Schema.Literal('tasdiq.project-bundle.v1'),
  resources: projectResourcesSchema,
  files: Schema.Record(portableFilePathSchema, portableFileTextSchema),
  metric_builds: Schema.optional(Schema.Record(portableFilePathSchema, portableFileTextSchema)),
}).check(
  Schema.makeFilter(({ files, metric_builds: builds = {}, resources }) => {
    const context: Schema.FilterIssue[] = [];
    refinePortableCredentials(resources, context);

    if (Object.keys(files).length > PORTABLE_MAX_FILES)
      context.push({
        path: ['files'],
        issue: `at most ${PORTABLE_MAX_FILES} files are allowed`,
      });

    if (
      [...Object.values(files), ...Object.values(builds)].reduce(
        (total, value) => total + utf8Bytes(value),
        0,
      ) > PORTABLE_MAX_TOTAL_FILE_BYTES
    )
      context.push({
        path: ['files'],
        issue: `bundle files must total at most ${PORTABLE_MAX_TOTAL_FILE_BYTES / 1024 ** 2} MiB`,
      });

    return context;
  }),
);

/** Submits an immutable revision using the existing evaluation selection contract. */
const cloudRunRequestSchema = Schema.Struct({
  revision_id: Schema.NonEmptyString.check(Schema.isMaxLength(128)),
  request: evalRunRequestSchema,
  idempotency_key: Schema.NonEmptyString.check(Schema.isMaxLength(128)),
});

/** Queue delivery carries identity only; workers load the authoritative persisted job. */
const cloudQueueMessageSchema = Schema.Struct({
  run_id: Schema.NonEmptyString.check(Schema.isMaxLength(128)),
});

type PortableProjectBundle = typeof portableProjectBundleSchema.Type;

type CloudRunRequest = typeof cloudRunRequestSchema.Type;

type CloudQueueMessage = typeof cloudQueueMessageSchema.Type;

export {
  PORTABLE_MAX_UPLOAD_BYTES,
  PORTABLE_MAX_FILES,
  PORTABLE_MAX_FILE_BYTES,
  PORTABLE_MAX_TOTAL_FILE_BYTES,
  portableProjectBundleSchema,
  cloudRunRequestSchema,
  cloudQueueMessageSchema,
  type PortableProjectBundle,
  type CloudRunRequest,
  type CloudQueueMessage,
};
