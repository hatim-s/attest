import * as Effect from 'effect/Effect';
import type { DatasetImportMapping } from '@attest/contracts';
import type { TestAuthoringCommand } from '@attest/local/test';

import { AttestCliError } from '../../../errors/cli-error.js';
import { outputFormat, promptContext, type MutationCliOptions } from '../../shared/cli-options.js';
import type { CommandContext } from '../../shared/command-context.js';
import { localTest } from '../../shared/local-modules.js';
import { renderCommandResult } from '../../shared/command-result.js';
import { ask, type PromptContext } from '../../shared/required-input.js';
import { runTestMutation } from './run-test-mutation.js';

type ImportRequest = Extract<
  TestAuthoringCommand,
  { command: 'test.case.import' | 'test.dataset.import' }
>;

type DatasetImportRequest = Extract<TestAuthoringCommand, { command: 'test.dataset.import' }>;

/**
 * Applies a `--yes` dataset import bound to its own dry run: the commit must match the previewed
 * project hash. When the dataset is shared by two or more tests, the preview is printed with it.
 */
const runConfirmedDatasetImport = (
  request: DatasetImportRequest,
  options: MutationCliOptions,
  context: CommandContext,
) =>
  Effect.gen(function* () {
    const { prepareImportSource, validateCommandRequest } = yield* localTest;

    const prepared = yield* prepareImportSource(
      request.source,
      context.workingDirectory,
      context.interaction.readImportStdin,
      request.import.format,
    );

    const preview = yield* runTestMutation(
      yield* validateCommandRequest('test.dataset.import', { ...request, dry_run: true }),
      options,
      context,
      prepared.source,
    );

    const { projectHashAfter, projectHashBefore } = preview;

    if (
      projectHashBefore === null ||
      projectHashBefore === undefined ||
      projectHashAfter === null ||
      projectHashAfter === undefined
    ) {
      return yield* Effect.fail(
        new AttestCliError('internal_error', 'Dataset import preview returned no project hash.'),
      );
    }

    const confirmed = yield* validateCommandRequest('test.dataset.import', {
      ...request,
      dry_run: false,
      if_project_hash: projectHashBefore,
      yes: true,
    });

    const committed = yield* runTestMutation(confirmed, options, context, prepared.source);
    const affectedTests = preview.result.affected_test_ids ?? [];

    const result =
      affectedTests.length < 2
        ? committed
        : {
            ...committed,
            result: {
              ...committed.result,
              shared_dataset_preview: {
                affected_test_ids: affectedTests,
                import: preview.result.import ?? null,
                operations: preview.result.operations,
                project_hash_after: projectHashAfter,
                project_hash_before: projectHashBefore,
              },
            },
          };

    context.io.output(renderCommandResult('test.dataset.import', outputFormat(options), result));
  });

const confirmed = (answer: string): boolean => {
  const normalized = answer.trim().toLowerCase();

  return normalized === 'y' || normalized === 'yes';
};

type SuggestedMappingsInput = {
  request: ImportRequest;
  csvHeaders: readonly string[];
  suggestions: readonly DatasetImportMapping[];
  prompt: PromptContext;
  context: CommandContext;
};

/** Fills in CSV mappings from the headers after the user accepts them; null when declined. */
const withSuggestedMappings = ({
  request,
  csvHeaders,
  suggestions,
  prompt,
  context,
}: SuggestedMappingsInput) =>
  Effect.gen(function* () {
    const { validateCommandRequest } = yield* localTest;

    const proposal = suggestions.map(({ destination, source }) => `${destination}=${source}`);

    const answer = (yield* ask(
      prompt,
      `Detected CSV headers: ${csvHeaders.join(', ')}. Use mappings ${proposal.join(', ')}? [Y/n]: `,
    ))
      .trim()
      .toLowerCase();

    if (answer === 'n' || answer === 'no') {
      context.io.output(
        'No changes made; pass explicit --map options to choose different mappings.',
      );

      return null;
    }

    return yield* validateCommandRequest(request.command, {
      ...request,
      import: { ...request.import, mapping: suggestions },
    });
  });

/** Prints a dry-run preview of an import and applies it only after an explicit yes. */
const runGuidedImport = (
  request: ImportRequest,
  options: MutationCliOptions,
  context: CommandContext,
) =>
  Effect.gen(function* () {
    const { prepareImportSource, validateCommandRequest } = yield* localTest;

    const prompt = promptContext(options, context.interaction, context.signal);

    const prepared = yield* prepareImportSource(
      request.source,
      context.workingDirectory,
      context.interaction.readImportStdin,
      request.import.format,
    );

    const { csvHeaders, suggestedMappings: suggestions } = prepared;
    const unmapped = (request.import.mapping?.length ?? 0) === 0;

    // Without a likely `input` column the import itself fails and lists the columns.
    const guided =
      unmapped && suggestions.some(({ destination }) => destination === 'input')
        ? yield* withSuggestedMappings({ request, csvHeaders, suggestions, prompt, context })
        : request;

    if (guided === null) return;

    const preview = yield* runTestMutation(
      yield* validateCommandRequest(guided.command, { ...guided, dry_run: true }),
      options,
      context,
      prepared.source,
    );

    context.io.output(renderCommandResult(guided.command, 'human', preview));

    if (!confirmed(yield* ask(prompt, 'Apply this import? [y/N]: '))) {
      context.io.output('No changes made; import was not applied.');

      return;
    }

    const applied = yield* validateCommandRequest(guided.command, {
      ...guided,
      dry_run: false,
      if_project_hash: preview.projectHashBefore,
      yes: true,
    });

    const result = yield* runTestMutation(applied, options, context, prepared.source);

    context.io.output(renderCommandResult(applied.command, outputFormat(options), result));
  });

export { runConfirmedDatasetImport, runGuidedImport };
