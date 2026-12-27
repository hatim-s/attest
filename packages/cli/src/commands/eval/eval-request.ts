import * as Effect from 'effect/Effect';
import {
  parseWithSchema,
  COMMAND_REQUEST_SCHEMA_ID,
  IDENTIFIER_LIMIT,
  isJsonObject,
  evalCancelRequestSchema,
  evalRunRequestSchema,
  type EvalCancelRequest,
  type EvalOutputMode,
  type EvalRunRequest,
  type JsonValue,
  type SchemaDiagnostic,
} from '@attest/contracts';
import type { Command } from 'commander';

import { AttestCliError } from '../../errors/cli-error.js';
import { authoredFieldPresence } from '../shared/cli-options.js';
import type { CommandContext } from '../shared/command-context.js';
import { assertNoRequestOverlap } from '../shared/command-request.js';
import { localAgent, localEval } from '../shared/local-modules.js';
import { ask, type PromptContext } from '../shared/required-input.js';

const MAX_CLI_CONCURRENCY = 256;

type EvalRunRequestFields = Partial<Pick<EvalRunRequest, 'tags' | 'folders' | 'output'>> & {
  agent?: EvalRunRequest['agent_id'];
  all?: Extract<EvalRunRequest, { all: true }>['all'];
  baseline?: EvalRunRequest['baseline_run_id'];
  caseIds?: EvalRunRequest['case_ids'];
  concurrency?: string;
  firstTurnOnly?: EvalRunRequest['first_turn_only'];
  datasetIds?: EvalRunRequest['dataset_ids'];
  junit?: EvalRunRequest['junit_path'];
  sample?: string;
  seed?: string;
  testIds?: Extract<EvalRunRequest, { test_ids: readonly string[] }>['test_ids'];
  timeout?: string;
  watch?: Extract<EvalRunRequest, { output: 'human' }>['watch'];
};

/** Flags remain a draft until numeric bounds and selection validate together. */
type EvalRunRequestDraft = Pick<EvalRunRequest, 'schema' | 'command' | 'output'> &
  Partial<Omit<EvalRunRequest, 'schema' | 'command' | 'output'>> & {
    all?: Extract<EvalRunRequest, { all: true }>['all'];
    test_ids?: Extract<EvalRunRequest, { test_ids: readonly string[] }>['test_ids'];
    watch?: Extract<EvalRunRequest, { output: 'human' }>['watch'];
  };

/** Which tests a run request selects: every test or named ones. */
type EvalSelection = { all: true } | { test_ids: readonly string[] };

type EvalCancelRequestFields = Partial<Pick<EvalCancelRequest, 'output' | 'force'>> & {
  runId?: EvalCancelRequest['run_id'];
};

/** Lists schema issues with JSON Pointer-style paths for the error `details`. */
const issueDiagnostics = (issues: readonly SchemaDiagnostic[]): JsonValue =>
  issues.map(({ message, path }) => ({ message, path: `/${path.map(String).join('/')}` }));

/**
 * Validates one eval run request, a draft built from flags or a decoded `--from-json` document,
 * through the published schema.
 */
const parseEvalRunRequest = Effect.fn('parseEvalRunRequest')(function* (
  value: EvalRunRequestDraft | JsonValue,
) {
  const parsed = parseWithSchema(evalRunRequestSchema, value);

  if (!parsed.ok) {
    return yield* new AttestCliError(
      'cli_usage',
      'The eval run request does not match its schema.',
      {
        hint: 'Run `attest help eval run --output json` and repair every diagnostic.',
        details: { diagnostics: issueDiagnostics(parsed.error.issues) },
      },
    );
  }

  if ((parsed.value.concurrency ?? 0) > MAX_CLI_CONCURRENCY) {
    return yield* new AttestCliError(
      'cli_usage',
      `The CLI run concurrency limit is ${MAX_CLI_CONCURRENCY}.`,
      { path: '/concurrency' },
    );
  }

  return parsed.value;
});

/** Validates one eval cancel request from flags or `--from-json` through the published schema. */
const parseEvalCancelRequest = Effect.fn('parseEvalCancelRequest')(function* (value: JsonValue) {
  const parsed = parseWithSchema(evalCancelRequestSchema, value);

  if (!parsed.ok) {
    return yield* new AttestCliError(
      'cli_usage',
      'The eval cancel request does not match its schema.',
      {
        hint: 'Run `attest help eval cancel --output json` and repair every diagnostic.',
        details: { diagnostics: issueDiagnostics(parsed.error.issues) },
      },
    );
  }

  return parsed.value;
});

/** Eval request documents own output too, including a root-position output option. */
const assertNoEvalFlags = Effect.fn('assertNoEvalFlags')(function* (command: Command) {
  const fields = authoredFieldPresence(
    command,
    new Set(['from-json', 'non-interactive', 'project']),
  );

  const optionNames = new Set(command.options.map((option) => option.name()));

  yield* assertNoRequestOverlap(
    [...fields].map((name) => (optionNames.has(name) ? `--${name}` : `<${name}>`)),
  );
});

/** Checks overlap, then adopts an allowed document output mode before validating the request. */
const readEvalRequestDocument = (input: {
  fromJson: string;
  command: Command;
  context: CommandContext;
  outputs: readonly EvalOutputMode[];
}) =>
  Effect.gen(function* () {
    const { fromJson, command, context, outputs } = input;

    yield* assertNoEvalFlags(command);

    const { readRequestDocument } = yield* localEval;

    const document = yield* readRequestDocument(fromJson, {
      hint: `Provide one ${COMMAND_REQUEST_SCHEMA_ID} document.`,
      readStdin: context.interaction.readStdin,
      workingDirectory: context.workingDirectory,
    });

    if (isJsonObject(document)) {
      const output = outputs.find((mode) => mode === document.output);

      if (output !== undefined) command.setOptionValueWithSource('output', output, 'config');
    }

    return document;
  });

/** Asks which tests to run; an empty answer or `all` selects every test. */
const promptForSelection = Effect.fn('promptForSelection')(function* (
  context: PromptContext,
): Effect.fn.Return<EvalSelection, AttestCliError> {
  const question = 'Test ids (space-separated) or all [all]: ';
  const answer = (yield* ask(context, question)).trim();

  if (answer.length === 0 || answer.toLowerCase() === 'all') return { all: true };

  return { test_ids: answer.split(/[\s,]+/u).filter((value) => value.length > 0) };
});

/** Turns run flags, or the selection wizard when no tests were named, into one run request. */
const createEvalRunRequest = Effect.fn('createEvalRunRequest')(function* (
  fields: EvalRunRequestFields,
  context: PromptContext,
) {
  const testIds = fields.testIds ?? [];

  if (fields.all === true && testIds.length > 0) {
    return yield* new AttestCliError('cli_usage', '`--all` conflicts with explicit test ids.', {
      path: '--all',
      hint: 'Pass either --all or one or more test ids.',
      details: { conflicting_fields: ['--all', '<test-id>'] },
    });
  }

  if (fields.seed !== undefined && fields.sample === undefined) {
    return yield* new AttestCliError('cli_usage', '`--seed` requires `--sample`.');
  }

  // The request schema has the same limit, but its error cannot name the option.
  if (fields.seed !== undefined && fields.seed.length > IDENTIFIER_LIMIT) {
    return yield* new AttestCliError(
      'cli_usage',
      `\`--seed\` must have at most ${IDENTIFIER_LIMIT} characters.`,
      { path: '--seed' },
    );
  }

  const output = fields.output ?? 'human';

  if (fields.watch === true && output !== 'human') {
    return yield* new AttestCliError('cli_usage', '`--watch` requires human output.', {
      path: '--watch',
      hint: 'Remove --watch or use --output human.',
      details: { conflicting_fields: ['--output', '--watch'] },
    });
  }

  let selection: EvalSelection;

  if (fields.all === true) selection = { all: true };
  else if (testIds.length > 0) selection = { test_ids: [...testIds] };
  else if (context.interactive) selection = yield* promptForSelection(context);
  else {
    return yield* new AttestCliError('cli_missing_input', 'Eval run selection is missing.', {
      path: '<test-id>|--all',
      hint: 'Pass one or more test ids, --all, or a complete --from-json request.',
    });
  }

  let request: EvalRunRequestDraft = {
    schema: COMMAND_REQUEST_SCHEMA_ID,
    command: 'eval.run',
    ...selection,
    output,
  };

  if (fields.agent !== undefined) request = { ...request, agent_id: fields.agent };

  if (fields.caseIds !== undefined) request = { ...request, case_ids: [...fields.caseIds] };

  if (fields.firstTurnOnly) request = { ...request, first_turn_only: true };

  if (fields.tags !== undefined) request = { ...request, tags: [...fields.tags] };

  if (fields.folders !== undefined) request = { ...request, folders: [...fields.folders] };

  if (fields.datasetIds !== undefined)
    request = { ...request, dataset_ids: [...fields.datasetIds] };

  if (fields.sample !== undefined) {
    let sample: NonNullable<EvalRunRequest['sample']> = { count: Number(fields.sample) };

    if (fields.seed !== undefined) sample = { ...sample, seed: fields.seed };
    request = { ...request, sample: sample };
  }

  if (fields.concurrency !== undefined)
    request = { ...request, concurrency: Number(fields.concurrency) };

  if (fields.timeout !== undefined)
    request = {
      ...request,
      timeout_ms: yield* (yield* localAgent).parseDuration(fields.timeout, '--timeout'),
    };

  if (fields.baseline !== undefined) request = { ...request, baseline_run_id: fields.baseline };

  if (fields.junit !== undefined) request = { ...request, junit_path: fields.junit };

  if (fields.watch !== undefined) request.watch = fields.watch;

  return yield* parseEvalRunRequest(request);
});

/** Turns cancellation flags into one cancel request. */
const createEvalCancelRequest = Effect.fn('createEvalCancelRequest')(function* (
  fields: EvalCancelRequestFields,
) {
  const runId = fields.runId?.trim();

  if (runId === undefined || runId.length === 0) {
    return yield* new AttestCliError('cli_missing_input', 'Eval cancellation requires a run id.', {
      path: '<run-id>',
      hint: 'Pass the immutable eval run id or a complete --from-json request.',
    });
  }

  const request = {
    schema: COMMAND_REQUEST_SCHEMA_ID,
    command: 'eval.cancel',
    run_id: runId,
    output: fields.output ?? 'human',
  };

  return yield* parseEvalCancelRequest(
    fields.force === true ? { ...request, force: true } : request,
  );
});

export {
  MAX_CLI_CONCURRENCY,
  createEvalCancelRequest,
  createEvalRunRequest,
  issueDiagnostics,
  parseEvalCancelRequest,
  parseEvalRunRequest,
  readEvalRequestDocument,
  type EvalCancelRequestFields,
  type EvalRunRequestFields,
};
