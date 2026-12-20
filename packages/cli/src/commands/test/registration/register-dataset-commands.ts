import type { CommandRequest } from '@attest/contracts';
import { CASE_SCHEMA_ID, DATASET_SCHEMA_ID } from '@attest/contracts';
import type { Command } from 'commander';

import { setMutationHelp } from '../../../help/command-help.js';
import {
  addMutationOptions,
  collect,
  mutationRequestFields,
  type MutationCliOptions,
} from '../../shared/cli-options.js';
import type { CommandContext } from '../../shared/command-context.js';
import { localTest } from '../../shared/local-modules.js';
import { requiredInput } from '../../shared/required-input.js';
import { confirmRemoval } from './confirm-removal.js';
import { runConfirmedDatasetImport, runGuidedImport } from './dataset-import-flow.js';
import {
  IMPORT_CONSTRAINTS,
  IMPORT_OPTION_HELP,
  addImportOptions,
  importRequestFields,
  type ImportCliOptions,
} from './import-options.js';
import { registerTestMutationAction, runAndRenderTestMutation } from './run-test-mutation.js';

type DatasetAddOptions = MutationCliOptions & { name?: string };

type DatasetImportOptions = ImportCliOptions & { as?: string; name?: string };

type DatasetAttachOptions = MutationCliOptions & { tag?: string[] };

/** Registers attached dataset authoring, import, and lifecycle commands. */
const registerTestDatasetCommands = (test: Command, context: CommandContext): void => {
  const dataset = test.command('dataset').description('Add, import, and attach datasets.');

  const datasetAdd = addMutationOptions(
    dataset.command('add').description('Add an empty dataset and attach it atomically.'),
  )
    .argument('[test-id]', 'test id')
    .argument('[dataset-id]', 'new dataset id')
    .option('--name <name>', 'dataset display name');

  registerTestMutationAction(datasetAdd, context, {
    command: 'test.dataset.add',
    build: function* ([testId, datasetId], options: DatasetAddOptions, prompt) {
      const id = yield* requiredInput(
        datasetId,
        { path: '<dataset-id>', question: 'Dataset id: ' },
        prompt,
      );

      return {
        ...mutationRequestFields('test.dataset.add', options),
        test_id: yield* requiredInput(testId, { path: '<test-id>', question: 'Test id: ' }, prompt),
        dataset: {
          schema: DATASET_SCHEMA_ID,
          case_schema: CASE_SCHEMA_ID,
          id,
          name: options.name?.trim() || id,
          case_count: 0,
        },
      };
    },
  });

  setMutationHelp(datasetAdd, { examples: ['attest test dataset add smoke regression'] });

  const datasetImport = addImportOptions(
    dataset
      .command('import')
      .description('Import a mapped CSV, JSON, or JSONL dataset and attach it.'),
  )
    .argument('[test-id]', 'test id')
    .argument('[source]', 'CSV/JSON/JSONL path or -')
    .option('--as <dataset-id>', 'new dataset id')
    .option('--name <name>', 'dataset display name');

  registerTestMutationAction(datasetImport, context, {
    command: 'test.dataset.import',
    build: function* ([testId, source], options: DatasetImportOptions, prompt) {
      let request: Extract<CommandRequest, { command: 'test.dataset.import' }> = {
        ...mutationRequestFields('test.dataset.import', options),
        test_id: yield* requiredInput(testId, { path: '<test-id>', question: 'Test id: ' }, prompt),
        source: yield* requiredInput(
          source,
          { path: '<source>', question: 'CSV/JSON/JSONL source: ' },
          prompt,
        ),
        as: yield* requiredInput(options.as, { path: '--as', question: 'Dataset id: ' }, prompt),
        import: importRequestFields(options),
      };

      if (options.name !== undefined) {
        request = { ...request, name: options.name };
      }

      return request;
    },
    execute: function* ({ request, options, prompt }) {
      if (request.dry_run !== true) {
        if (request.yes === true) {
          return yield* runConfirmedDatasetImport(request, options, context);
        }

        if (prompt.interactive) {
          return yield* runGuidedImport(request, options, context);
        }
      }

      yield* runAndRenderTestMutation(request, options, context);
    },
  });

  setMutationHelp(datasetImport, {
    examples: [
      'attest test dataset import smoke ./cases.jsonl --as regression',
      'attest test dataset import smoke ./cases.csv --as regression --map input.question=prompt',
      'printf \'%s\\n\' \'{"schema":"attest.command-request","command":"test.dataset.import","test_id":"smoke","source":"./cases.jsonl","as":"regression","import":{"format":"jsonl","mapping":[{"destination":"input","source":"/prompt"}],"sync":"append","on_conflict":"error"}}\' | attest test dataset import --from-json - --output json',
    ],
    constraints: [
      ...IMPORT_CONSTRAINTS,
      'An existing dataset id requires sync=upsert; shared updates always show a semantic dry-run preview, and yes=true bypasses only its confirmation prompt.',
    ],
    options: IMPORT_OPTION_HELP,
  });

  const datasetAttach = addMutationOptions(
    dataset.command('attach').description('Attach a dataset.'),
  )
    .argument('[test-id]', 'test id')
    .argument('[dataset-id]', 'dataset id')
    .option('--tag <tag>', 'all-tags attachment filter', collect);

  registerTestMutationAction(datasetAttach, context, {
    command: 'test.dataset.attach',
    build: function* ([testId, datasetId], options: DatasetAttachOptions, prompt) {
      let request: Extract<CommandRequest, { command: 'test.dataset.attach' }> = {
        ...mutationRequestFields('test.dataset.attach', options),
        test_id: yield* requiredInput(testId, { path: '<test-id>', question: 'Test id: ' }, prompt),
        dataset_id: yield* requiredInput(
          datasetId,
          { path: '<dataset-id>', question: 'Dataset id: ' },
          prompt,
        ),
      };

      if (options.tag !== undefined) {
        request = { ...request, tags: options.tag };
      }

      return request;
    },
  });

  setMutationHelp(datasetAttach, { examples: ['attest test dataset attach smoke regression'] });

  const datasetDetach = addMutationOptions(
    dataset.command('detach').description('Detach a dataset.'),
  )
    .argument('[test-id]', 'test id')
    .argument('[dataset-id]', 'dataset id');

  registerTestMutationAction(datasetDetach, context, {
    command: 'test.dataset.detach',
    build: function* ([testId, datasetId], options, prompt) {
      return {
        ...mutationRequestFields('test.dataset.detach', options),
        test_id: yield* requiredInput(testId, { path: '<test-id>', question: 'Test id: ' }, prompt),
        dataset_id: yield* requiredInput(
          datasetId,
          { path: '<dataset-id>', question: 'Dataset id: ' },
          prompt,
        ),
      };
    },
  });

  setMutationHelp(datasetDetach, { examples: ['attest test dataset detach smoke regression'] });

  const datasetRename = addMutationOptions(
    dataset.command('rename').description('Rename a dataset and every attachment atomically.'),
  )
    .argument('[dataset-id]', 'current dataset id')
    .argument('[new-id]', 'new dataset id');

  registerTestMutationAction(datasetRename, context, {
    command: 'test.dataset.rename',
    build: function* ([datasetId, newId], options, prompt) {
      return {
        ...mutationRequestFields('test.dataset.rename', options),
        dataset_id: yield* requiredInput(
          datasetId,
          { path: '<dataset-id>', question: 'Current dataset id: ' },
          prompt,
        ),
        new_id: yield* requiredInput(
          newId,
          { path: '<new-id>', question: 'New dataset id: ' },
          prompt,
        ),
      };
    },
  });

  setMutationHelp(datasetRename, {
    examples: ['attest test dataset rename regression regression-renamed'],
  });

  const datasetRemove = addMutationOptions(
    dataset.command('remove').description('Remove an unattached dataset.'),
  ).argument('[dataset-id]', 'dataset id');

  registerTestMutationAction(datasetRemove, context, {
    command: 'test.dataset.remove',
    build: function* ([datasetId], options, prompt) {
      return {
        ...mutationRequestFields('test.dataset.remove', options),
        dataset_id: yield* requiredInput(
          datasetId,
          { path: '<dataset-id>', question: 'Dataset id: ' },
          prompt,
        ),
      };
    },
    execute: function* ({ request, options }) {
      if (request.dry_run !== true) {
        yield* (yield* localTest).runTestDatasetRemovePreflight({
          datasetId: request.dataset_id,
          project: options.project,
          workingDirectory: context.workingDirectory,
        });
      }

      if (
        !(yield* confirmRemoval({
          request,
          label: `dataset ${request.dataset_id}`,
          options,
          context,
        }))
      ) {
        return;
      }

      yield* runAndRenderTestMutation(request, options, context);
    },
  });

  setMutationHelp(datasetRemove, { examples: ['attest test dataset remove regression --yes'] });
};

export { registerTestDatasetCommands };
