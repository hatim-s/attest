import {
  TasdiqError,
  isString,
  parseWithSchema,
  stripStruct,
  type CliError,
  type CliFailureExitCode,
  type JsonValue,
} from '@tasdiq/contracts';
import {
  LocalError,
  classifyForeignFailure,
  type CallerPath,
  type LocalInfrastructureFailure,
} from '@tasdiq/local';
import { StoreError } from '@tasdiq/core';
import { CommanderError } from 'commander';
import * as Cause from 'effect/Cause';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';

import { getCliErrorDefinition, type CliErrorCode } from './error-catalog.js';
import { renderFileLists } from './render-file-lists.js';
import {
  toTerminalBlock,
  toTerminalLine,
  toTerminalText,
} from '../commands/shared/terminal-text.js';

type TasdiqCliErrorOptions = ErrorOptions & {
  path?: CallerPath;
  hint?: string;
  details?: JsonValue;
  /** Replaces the catalog's answer when this failure would only repeat. */
  retryable?: false;
};

type SerializedCliFailure = {
  error: CliError;
  exitCode: CliFailureExitCode;
};

/** A failure the CLI expects, carrying only fields that are safe to print or serialize. */
class TasdiqCliError extends TasdiqError {
  readonly code: CliErrorCode;
  readonly path: CallerPath | undefined;
  readonly hint: string | undefined;
  readonly details: JsonValue | undefined;
  readonly retryable: false | undefined;

  constructor(code: CliErrorCode, message: string, options?: TasdiqCliErrorOptions) {
    super(code, message, options);
    this.code = code;
    this.path = options?.path;
    this.hint = options?.hint;
    this.details = options?.details;
    this.retryable = options?.retryable;
  }
}

/**
 * Every failure a command program can end with. Any `TasdiqError` subclass, including a future
 * one, renders by design as `unclassified` with its `cause_code`. Only the tagged members outside
 * `TasdiqError` are checked at compile time: a new one fails `serializeCliFailure`'s exhaustive
 * switch until it gets a rendering.
 */
type CliCommandFailure =
  /** CLI flag, prompt and output failures with catalog codes. */
  | TasdiqCliError
  /** Local application failures with catalog codes, including project load and transactions. */
  | LocalError
  /** Coded errors from core, executor and runtime that the CLI catalog does not name. */
  | TasdiqError
  | StoreError
  /** Uncoded filesystem, process and listener failures inside local operations. */
  | LocalInfrastructureFailure
  /** Failures of foreign code: agent transports, metrics, the eval event stream, callbacks. */
  | Cause.UnknownError;

/** What the root renders: a command failure, or Commander's own usage error from parsing. */
type CliFailure = CliCommandFailure | CommanderError;

/** Builds the catalog envelope shared by every internal error. */
const internalFailure = (message: string, details?: JsonValue): SerializedCliFailure => {
  const definition = getCliErrorDefinition('internal_error');

  return {
    error: {
      code: definition.code,
      message,
      hint: definition.repairs[0],
      retryable: definition.retryable,
      details,
    },
    exitCode: definition.exit_code,
  };
};

/** A coded error outside the CLI catalog keeps only its code, under `details.cause_code`. */
const unclassifiedFailure = (code: string): SerializedCliFailure =>
  internalFailure('The command failed with an unclassified Tasdiq error.', { cause_code: code });

/**
 * Maps one typed failure to its catalog error and exit code. An uncoded failure loses its
 * message because it can carry paths, secrets, or stack details.
 */
const serializeCliFailure = (failure: CliFailure): SerializedCliFailure => {
  if (failure instanceof TasdiqCliError || failure instanceof LocalError) {
    const definition = getCliErrorDefinition(failure.code);

    return {
      error: {
        code: failure.code,
        message: failure.message,
        path: failure.path,
        hint: failure.hint,
        retryable: failure.retryable ?? definition.retryable,
        details: failure.details,
      },
      exitCode: definition.exit_code,
    };
  }

  if (failure instanceof CommanderError) {
    const definition = getCliErrorDefinition('cli_usage');

    return {
      error: {
        code: definition.code,
        message: failure.message,
        hint: definition.repairs[0],
        retryable: definition.retryable,
      },
      exitCode: definition.exit_code,
    };
  }

  if (failure instanceof TasdiqError) return unclassifiedFailure(failure.code);

  switch (failure._tag) {
    case 'StoreError':
      return unclassifiedFailure(failure.code);
    case 'AnchoredFileFailure':
    case 'AnchoredCleanupFailure':
    case 'ViewServerFailure':
    case 'UnknownError':
      return internalFailure('The command failed with an unknown internal error.');
  }
};

/** Maps a squashed Cause, a failure or a defect value, the way `serializeCliFailure` maps it. */
const serializeCliError = (cause: unknown): SerializedCliFailure =>
  serializeCliFailure(cause instanceof CommanderError ? cause : classifyForeignFailure(cause));

/**
 * Maps a failed command Cause. Its first typed failure renders by type; only a Cause without one,
 * a defect or an interruption, renders its squashed value. `Cause.squash` also picks the first
 * failure, so both paths report the same value.
 */
const serializeCliCause = (cause: Cause.Cause<CliFailure>): SerializedCliFailure => {
  const failure = Cause.findError(cause);

  return Result.isSuccess(failure)
    ? serializeCliFailure(failure.success)
    : serializeCliError(Cause.squash(cause));
};

/** Formats an already redacted excerpt for human terminals. */
const excerptLines = (label: string, excerpt: string): string[] => [
  `${label}:`,
  ...toTerminalText(excerpt)
    .trim()
    .split('\n')
    .map((line) => `  ${line}`),
];

const invocationEvidenceSchema = stripStruct({
  diagnostics: Schema.optional(stripStruct({ stderr_excerpt: Schema.optional(Schema.String) })),
  raw_excerpt: Schema.optional(stripStruct({ text: Schema.String })),
});

const diagnosticListSchema = stripStruct({
  diagnostics: Schema.Array(Schema.Unknown),
});

const diagnosticSchema = Schema.Union([
  Schema.String,
  stripStruct({
    message: Schema.String,
    path: Schema.optional(Schema.String),
    source: Schema.optional(Schema.String),
    /** The place in an imported file, as `row 3, /input`, or in a flag, as `/input in --turn`. */
    location: Schema.optional(Schema.String),
  }),
]);

const fileDetailsSchema = stripStruct({ file: Schema.String });

const MAXIMUM_DIAGNOSTIC_LINES = 10;

/** Reads optional invocation excerpts and validation diagnostics from CLI error details. */
const renderDiagnosticLines = ({
  code,
  message: summary,
  path: errorPath,
  details,
}: CliError): string[] => {
  if (code === 'invocation_failed') {
    const evidence = parseWithSchema(invocationEvidenceSchema, details);

    if (evidence.ok) {
      const { diagnostics, raw_excerpt: rawExcerpt } = evidence.value;
      const stderr = diagnostics?.stderr_excerpt;
      const lines = stderr?.trim() ? excerptLines('Agent stderr', stderr) : [];

      if (rawExcerpt?.text.trim()) lines.push(...excerptLines('Response excerpt', rawExcerpt.text));

      return lines;
    }
  }

  const list = parseWithSchema(diagnosticListSchema, details);

  if (!list.ok) return [];

  const lines = new Set(
    list.value.diagnostics.flatMap((entry) => {
      const item = parseWithSchema(diagnosticSchema, entry);

      if (!item.ok) return [];

      if (isString(item.value)) return [`  ${toTerminalLine(item.value)}`];
      const { location, source, path, message } = item.value;

      const isRepeated =
        path === errorPath &&
        summary.includes(message) &&
        (location === undefined || summary.includes(location));

      // A single issue often repeats the summary line above it.
      if (message === summary || isRepeated) return [];
      const address = toTerminalLine(location ?? [source, path].filter(Boolean).join(':'));
      const text = toTerminalLine(message);

      return [address.length === 0 ? `  ${text}` : `  ${address}: ${text}`];
    }),
  );

  const omitted = lines.size - MAXIMUM_DIAGNOSTIC_LINES;

  return [
    ...[...lines].slice(0, MAXIMUM_DIAGNOSTIC_LINES),
    ...(omitted > 0 ? [`  ${omitted} more diagnostics.`] : []),
  ];
};

/** Renders the error message, path, available evidence, and hint for stderr. */
const renderCliError = (error: CliError): string => {
  const lines = [`${error.code}: ${toTerminalBlock(error.message)}`];

  if (error.path !== undefined) lines.push(`Path: ${toTerminalLine(error.path)}`);
  const about = parseWithSchema(fileDetailsSchema, error.details);

  // Most messages already name their file.
  if (about.ok && !error.message.includes(about.value.file))
    lines.push(`File: ${toTerminalLine(about.value.file)}`);
  lines.push(...renderDiagnosticLines(error), ...renderFileLists(error.details));

  if (error.hint !== undefined) lines.push(`Hint: ${toTerminalBlock(error.hint)}`);

  return lines.join('\n');
};

export {
  TasdiqCliError,
  renderCliError,
  serializeCliCause,
  serializeCliError,
  type CliCommandFailure,
  type CliFailure,
  type SerializedCliFailure,
};
