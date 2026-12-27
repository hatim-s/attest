import { nonnegativeIntegerSchema, timestampSchema } from '../schema/scalars.js';
import * as Schema from 'effect/Schema';

import { metricPresetSchema } from '../metric/presets.js';
import { jsonValueSchema, sha256Schema } from '../project/shared.js';
import {
  CLI_ERROR_CATALOG_SCHEMA_ID,
  CLI_EVENT_SCHEMA_ID,
  CLI_HELP_SCHEMA_ID,
  CLI_RESULT_SCHEMA_ID,
} from '../schema/identifiers.js';

const cliCommandSchema = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/, {
    message: 'must be a dotted lowercase command path',
  }),
);

const cliPathSchema = Schema.NonEmptyString;

/** How a command that returned an error exits. Never 1, so a CI job can tell it from a bad grade. */
const cliFailureExitCodeSchema = Schema.Literals([2, 3, 4, 130]);

/** Exit 1 means that Tasdiq graded something and it did not pass. */
const cliExitCodeSchema = Schema.Literals([0, 1, ...cliFailureExitCodeSchema.literals]);

/** Carries a stable non-fatal diagnostic alongside a successful result. */
const cliWarningSchema = Schema.Struct({
  hint: Schema.optional(Schema.String),
  code: Schema.NonEmptyString,
  message: Schema.NonEmptyString,
  path: Schema.optional(cliPathSchema),
  details: Schema.optional(jsonValueSchema),
});

/** Carries the stable failure identity and repair data exposed to CLI callers. */
const cliErrorSchema = Schema.Struct({
  code: Schema.NonEmptyString,
  message: Schema.NonEmptyString,
  path: Schema.optional(cliPathSchema),
  hint: Schema.optional(Schema.NonEmptyString),
  retryable: Schema.Boolean,
  details: Schema.optional(jsonValueSchema),
});

const cliSuccessResultSchema = Schema.Struct({
  schema: Schema.Literal(CLI_RESULT_SCHEMA_ID),
  ok: Schema.Literal(true),
  command: cliCommandSchema,
  project_hash_before: Schema.NullOr(sha256Schema),
  project_hash_after: Schema.NullOr(sha256Schema),
  result: jsonValueSchema,
  warnings: Schema.Array(cliWarningSchema),
});

const cliFailureResultSchema = Schema.Struct({
  schema: Schema.Literal(CLI_RESULT_SCHEMA_ID),
  ok: Schema.Literal(false),
  command: cliCommandSchema,
  error: cliErrorSchema,
});

/** Defines the one-document response emitted by every non-streaming machine command. */
const cliResultSchema = Schema.Union([cliSuccessResultSchema, cliFailureResultSchema]);

/** Defines one deterministic line in a CLI JSONL stream. */
const cliEventSchema = Schema.Struct({
  schema: Schema.Literal(CLI_EVENT_SCHEMA_ID),
  sequence: nonnegativeIntegerSchema,
  time: timestampSchema,
  event: Schema.String.check(
    Schema.isPattern(/^[a-z][a-z0-9_]*$/, { message: 'must be a lowercase event name' }),
  ),
  data: jsonValueSchema,
});

// Help leaves out what is empty, false or the default, because agents pay for every byte of it.

const cliHelpArgumentSchema = Schema.Struct({
  usage: Schema.NonEmptyString,
  description: Schema.optional(Schema.NonEmptyString),
  choices: Schema.optional(Schema.Array(jsonValueSchema)),
  default: Schema.optional(jsonValueSchema),
});

const cliHelpOptionSchema = Schema.Struct({
  flags: Schema.NonEmptyString,
  description: Schema.NonEmptyString,
  required: Schema.optional(Schema.Literal(true)),
  repeatable: Schema.optional(Schema.Literal(true)),
  choices: Schema.optional(Schema.Array(jsonValueSchema)),
  default: Schema.optional(jsonValueSchema),
  conflicts: Schema.optional(Schema.Array(Schema.NonEmptyString)),
  implies: Schema.optional(Schema.Array(Schema.NonEmptyString)),
});

const cliHelpCommandSchema = Schema.Struct({
  path: Schema.Array(Schema.NonEmptyString),
  usage: Schema.NonEmptyString,
  summary: Schema.NonEmptyString,
  alias_for: Schema.optional(cliCommandSchema),
  arguments: Schema.optional(Schema.Array(cliHelpArgumentSchema)),
  options: Schema.optional(Schema.Array(cliHelpOptionSchema)),
  constraints: Schema.optional(Schema.Array(Schema.NonEmptyString)),
  request_schema: Schema.optional(Schema.NonEmptyString),
  examples: Schema.optional(Schema.Array(Schema.NonEmptyString)),
  presets: Schema.optional(Schema.Array(metricPresetSchema)),
});

/** One line of the command index. */
const cliHelpIndexEntrySchema = Schema.Struct({
  usage: Schema.NonEmptyString,
  summary: Schema.NonEmptyString,
});

/**
 * Describes one command in full. A command group, `tasdiq` itself included, also lists every
 * command below it. `common_options` holds the options that many commands share.
 */
const cliHelpSchema = Schema.Struct({
  schema: Schema.Literal(CLI_HELP_SCHEMA_ID),
  command: cliHelpCommandSchema,
  common_options: Schema.optional(Schema.Array(cliHelpOptionSchema)),
  commands: Schema.optional(Schema.Array(cliHelpIndexEntrySchema)),
});

/** Defines one stable catalog entry including the repair and process-status contract. */
const cliErrorDefinitionSchema = Schema.Struct({
  code: Schema.NonEmptyString,
  meaning: Schema.NonEmptyString,
  likely_causes: Schema.Array(Schema.NonEmptyString),
  retryable: Schema.Boolean,
  exit_code: cliFailureExitCodeSchema,
  repairs: Schema.Array(Schema.NonEmptyString),
});

/** Defines the error registry returned by `tasdiq errors`. */
const cliErrorCatalogSchema = Schema.Struct({
  schema: Schema.Literal(CLI_ERROR_CATALOG_SCHEMA_ID),
  errors: Schema.Array(cliErrorDefinitionSchema),
});

type CliError = typeof cliErrorSchema.Type;

type CliErrorCatalog = typeof cliErrorCatalogSchema.Type;

type CliErrorDefinition = typeof cliErrorDefinitionSchema.Type;

type CliEvent = typeof cliEventSchema.Type;

type CliExitCode = typeof cliExitCodeSchema.Type;

type CliFailureExitCode = typeof cliFailureExitCodeSchema.Type;

type CliFailureResult = typeof cliFailureResultSchema.Type;

type CliHelp = typeof cliHelpSchema.Type;

type CliResult = typeof cliResultSchema.Type;

type CliSuccessResult = typeof cliSuccessResultSchema.Type;

type CliWarning = typeof cliWarningSchema.Type;

export {
  cliCommandSchema,
  cliErrorCatalogSchema,
  cliErrorDefinitionSchema,
  cliErrorSchema,
  cliEventSchema,
  cliExitCodeSchema,
  cliFailureExitCodeSchema,
  cliFailureResultSchema,
  cliHelpArgumentSchema,
  cliHelpOptionSchema,
  cliHelpSchema,
  cliResultSchema,
  cliSuccessResultSchema,
  cliWarningSchema,
  type CliError,
  type CliErrorCatalog,
  type CliErrorDefinition,
  type CliEvent,
  type CliExitCode,
  type CliFailureExitCode,
  type CliFailureResult,
  type CliHelp,
  type CliResult,
  type CliSuccessResult,
  type CliWarning,
};
