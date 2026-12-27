import type { CallerPath } from '@attest/local';
import * as Effect from 'effect/Effect';
import {
  COMMAND_REQUEST_SCHEMA_ID,
  IDENTIFIER_LIMIT,
  MAX_EVAL_CONCURRENCY,
  type EvalCancelRequest,
  type EvalRunRequest,
} from '@attest/contracts';

import { AttestCliError } from '../../errors/cli-error.js';
import { localAgent } from '../shared/local-modules.js';
import { ask, type PromptContext } from '../shared/required-input.js';

type EvalRunRequestFields = Partial<Pick<EvalRunRequest, 'tags' | 'folders' | 'watch'>> & {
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
};

/** Which tests a run request selects: every test or named ones. */
type EvalSelection = { all: true } | { test_ids: readonly string[] };

/** Reads a flag that counts something. */
const parseCount = Effect.fn('parseCount')(function* (value: string, path: CallerPath) {
  if (/^[1-9]\d*$/u.test(value)) return Number(value);

  return yield* new AttestCliError('cli_usage', `"${value}" is not a whole number above zero.`, {
    path,
    hint: `Write a number, such as ${path} 4.`,
  });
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

/**
 * Turns run flags, or the selection wizard when no tests were named, into one run request. The
 * caller validates it, because ids are still what the caller typed.
 */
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
    return yield* new AttestCliError('cli_usage', '`--seed` requires `--sample`.', {
      path: '--seed',
    });
  }

  // The request schema has the same limit, but its error cannot name the option.
  if (fields.seed !== undefined && fields.seed.length > IDENTIFIER_LIMIT) {
    return yield* new AttestCliError(
      'cli_usage',
      `\`--seed\` must have at most ${IDENTIFIER_LIMIT} characters.`,
      { path: '--seed' },
    );
  }

  let selection: EvalSelection;

  if (fields.all === true) selection = { all: true };
  else if (testIds.length > 0) selection = { test_ids: [...testIds] };
  else if (context.interactive) selection = yield* promptForSelection(context);
  else {
    return yield* new AttestCliError('cli_missing_input', 'Eval run selection is missing.', {
      path: '<test-id>',
      hint: 'Pass one or more test ids, --all, or a complete --from-json request.',
    });
  }

  let request: EvalRunRequest = {
    schema: COMMAND_REQUEST_SCHEMA_ID,
    command: 'eval.run',
    ...selection,
  };

  if (fields.agent !== undefined) request = { ...request, agent_id: fields.agent };

  if (fields.caseIds !== undefined) request = { ...request, case_ids: [...fields.caseIds] };

  if (fields.firstTurnOnly) request = { ...request, first_turn_only: true };

  if (fields.tags !== undefined) request = { ...request, tags: [...fields.tags] };

  if (fields.folders !== undefined) request = { ...request, folders: [...fields.folders] };

  if (fields.datasetIds !== undefined)
    request = { ...request, dataset_ids: [...fields.datasetIds] };

  if (fields.sample !== undefined) {
    let sample: NonNullable<EvalRunRequest['sample']> = {
      count: yield* parseCount(fields.sample, '--sample'),
    };

    if (fields.seed !== undefined) sample = { ...sample, seed: fields.seed };
    request = { ...request, sample: sample };
  }

  if (fields.concurrency !== undefined) {
    const concurrency = yield* parseCount(fields.concurrency, '--concurrency');

    // As for the seed, the schema's own error cannot name the option.
    if (concurrency > MAX_EVAL_CONCURRENCY) {
      return yield* new AttestCliError(
        'cli_usage',
        `\`--concurrency\` takes at most ${MAX_EVAL_CONCURRENCY}.`,
        { path: '--concurrency' },
      );
    }

    request = { ...request, concurrency };
  }

  if (fields.timeout !== undefined)
    request = {
      ...request,
      timeout_ms: yield* (yield* localAgent).parseDuration(fields.timeout, '--timeout'),
    };

  if (fields.baseline !== undefined) request = { ...request, baseline_run_id: fields.baseline };

  if (fields.junit !== undefined) request = { ...request, junit_path: fields.junit };

  if (fields.watch !== undefined) request = { ...request, watch: fields.watch };

  return request;
});

/** Builds the cancel request for the run id argument. */
const createEvalCancelRequest = Effect.fn('createEvalCancelRequest')(function* (
  runId: string | undefined,
  force?: boolean,
): Effect.fn.Return<EvalCancelRequest, AttestCliError> {
  const id = runId?.trim();

  if (id === undefined || id.length === 0) {
    return yield* new AttestCliError('cli_missing_input', 'Eval cancellation requires a run id.', {
      path: '<run-id>',
      hint: 'Pass the run id or `latest`, or a complete --from-json request.',
    });
  }

  const request: EvalCancelRequest = {
    schema: COMMAND_REQUEST_SCHEMA_ID,
    command: 'eval.cancel',
    run_id: id,
  };

  return force === true ? { ...request, force: true } : request;
});

export { createEvalCancelRequest, createEvalRunRequest, type EvalRunRequestFields };
