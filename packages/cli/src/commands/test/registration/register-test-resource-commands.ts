import * as Effect from 'effect/Effect';
import { TEST_RESOURCE_SCHEMA_ID, testCheckSchema, type TestCheck } from '@attest/contracts';
import { Option, type Command } from 'commander';

import { AttestCliError } from '../../../errors/cli-error.js';
import { setCliCommandHelpMetadata, setMutationHelp } from '../../../help/command-help.js';
import {
  addCommonOptions,
  addMutationOptions,
  collect,
  mutationRequestFields,
  outputFormat,
  promptContext,
  type CommonCliOptions,
  type MutationCliOptions,
} from '../../shared/cli-options.js';
import type { CommandContext } from '../../shared/command-context.js';
import { localTest } from '../../shared/local-modules.js';
import { renderCommandResult } from '../../shared/command-result.js';
import { requiredInput } from '../../shared/required-input.js';
import { confirmRemoval } from './confirm-removal.js';
import {
  addImportSourceOptions,
  importRequestFields,
  type ImportCliOptions,
} from './import-options.js';
import { registerTestMutationAction, runAndRenderTestMutation } from './run-test-mutation.js';

type WriterOptions = MutationCliOptions & {
  turnWriterAgent?: string;
  turnWriterModel?: string;
};

type CaseSourceOptions = Pick<ImportCliOptions, 'format' | 'map' | 'parseJson' | 'recordsPointer'>;

type TestAddOptions = WriterOptions &
  CaseSourceOptions & {
    agent?: string;
    cases?: string;
    check?: TestCheck;
    metric?: string[];
    name?: string;
  };

/** Reads the cases to import with the test. The source flags mean nothing without `--cases`. */
const caseImportFromFlags = Effect.fn('caseImportFromFlags')(function* (options: TestAddOptions) {
  const { cases, format, map, parseJson, recordsPointer } = options;
  const source: CaseSourceOptions = { format, map, parseJson, recordsPointer };

  if (cases !== undefined) return { source: cases, import: importRequestFields(source) };

  if (Object.values(source).some((value) => value !== undefined)) {
    return yield* new AttestCliError(
      'cli_usage',
      'These flags describe a case file, but there is none.',
      {
        path: '--cases',
        hint: 'Add --cases <file>, or drop --map, --format, --parse-json and --records-pointer.',
      },
    );
  }

  return undefined;
});

/** Both authoring commands accept the same mutually exclusive writer flags. */
const addWriterOptions = (command: Command) =>
  command
    .addOption(
      new Option('--turn-writer-agent <id>', 'agent that writes generated turns').conflicts(
        'turnWriterModel',
      ),
    )
    .addOption(
      new Option(
        '--turn-writer-model <provider/model>',
        'model that writes generated turns',
      ).conflicts('turnWriterAgent'),
    );

const writerFromFlags = ({ turnWriterAgent, turnWriterModel }: WriterOptions) => {
  if (turnWriterAgent !== undefined) return { agent_id: turnWriterAgent };

  if (turnWriterModel !== undefined) return { model: turnWriterModel };

  return undefined;
};

/** Registers test resource authoring and inspection commands. */
const registerTestResourceCommands = (test: Command, context: CommandContext): void => {
  const add = addWriterOptions(
    addImportSourceOptions(
      addMutationOptions(
        test
          .command('add')
          .description('Add a test bound to one agent, with its cases and metrics.'),
      )
        .argument('[test-id]', 'test id')
        .option('--agent <agent-id>', 'existing agent id')
        .option('--name <name>', 'test display name')
        .option('--metric <metric-id>', 'attached metric id', collect)
        .addOption(
          new Option(
            '--check <preset>',
            'compare the output with the expected value of each case; adds the metric if it is missing',
          ).choices(testCheckSchema.literals),
        )
        .option('--cases <file>', 'CSV, JSON or JSONL file of cases to import, or -'),
    ),
  );

  registerTestMutationAction(add, context, {
    command: 'test.add',
    build: function* ([testId], options: TestAddOptions, prompt) {
      const id = yield* requiredInput(testId, { path: '<test-id>', question: 'Test id: ' }, prompt);

      const agentId = yield* requiredInput(
        options.agent,
        { path: '--agent', question: 'Existing agent id: ' },
        prompt,
      );

      return {
        ...mutationRequestFields('test.add', options),
        test: {
          schema: TEST_RESOURCE_SCHEMA_ID,
          id,
          name: options.name?.trim() || id,
          agent_id: agentId,
          turn_writer: writerFromFlags(options),
          cases: [],
          datasets: [],
          metrics: (options.metric ?? []).map((metric_id) => ({ metric_id })),
        },
        case_import: yield* caseImportFromFlags(options),
        check: options.check,
      };
    },
  });

  setMutationHelp(add, {
    examples: [
      'attest test add faq --agent support --cases ./faq.csv --check output-equals',
      'attest test add faq --agent support --cases ./faq.csv --map input=question --map expected=answer --check output-contains',
      'attest test add --from-json ./test-add.json --output json',
    ],
  });

  const edit = addWriterOptions(
    addMutationOptions(
      test.command('edit').description('Set the writer for generated story turns.'),
    ).argument('[test-id]', 'test id'),
  );

  registerTestMutationAction(edit, context, {
    command: 'test.edit',
    build: function* ([testId], options: WriterOptions, prompt) {
      const writer = writerFromFlags(options);

      if (writer === undefined)
        return yield* new AttestCliError('cli_missing_input', 'Choose a turn writer.', {
          hint: 'Pass --turn-writer-agent <id> or --turn-writer-model <provider/model>.',
        });

      return {
        ...mutationRequestFields('test.edit', options),
        test_id: yield* requiredInput(testId, { path: '<test-id>', question: 'Test id: ' }, prompt),
        turn_writer: writer,
      };
    },
  });

  setMutationHelp(edit, { examples: ['attest test edit smoke --turn-writer-agent customer'] });

  const list = addCommonOptions(test.command('list').description('List tests.')).action(
    (options: CommonCliOptions) =>
      context.submit(
        Effect.gen(function* () {
          const { runTestListCommand } = yield* localTest;

          const result = yield* runTestListCommand({
            project: options.project,
            workingDirectory: context.workingDirectory,
          });

          context.io.output(renderCommandResult('test.list', outputFormat(options), result));
        }),
      ),
  );

  setCliCommandHelpMetadata(list, { examples: ['attest test list --output json'] });

  const show = addCommonOptions(test.command('show').description('Show one test.'))
    .argument('[test-id]', 'test id')
    .action((testId: string | undefined, options: CommonCliOptions) =>
      context.submit(
        Effect.gen(function* () {
          const id = yield* requiredInput(
            testId,
            { path: '<test-id>', question: 'Test id: ' },
            promptContext(options, context.interaction, context.signal),
          );

          const { runTestShowCommand } = yield* localTest;

          const result = yield* runTestShowCommand({
            project: options.project,
            testId: id,
            workingDirectory: context.workingDirectory,
          });

          context.io.output(renderCommandResult('test.show', outputFormat(options), result));
        }),
      ),
    );

  setCliCommandHelpMetadata(show, { examples: ['attest test show smoke --output json'] });

  const rename = addMutationOptions(test.command('rename').description('Rename one test.'))
    .argument('[test-id]', 'current test id')
    .argument('[new-id]', 'new test id');

  registerTestMutationAction(rename, context, {
    command: 'test.rename',
    build: function* ([testId, newId], options, prompt) {
      return {
        ...mutationRequestFields('test.rename', options),
        test_id: yield* requiredInput(
          testId,
          { path: '<test-id>', question: 'Current test id: ' },
          prompt,
        ),
        new_id: yield* requiredInput(
          newId,
          { path: '<new-id>', question: 'New test id: ' },
          prompt,
        ),
      };
    },
  });

  setMutationHelp(rename, { examples: ['attest test rename smoke smoke-renamed --dry-run'] });

  const remove = addMutationOptions(
    test.command('remove').description('Remove one test.'),
  ).argument('[test-id]', 'test id');

  registerTestMutationAction(remove, context, {
    command: 'test.remove',
    build: function* ([testId], options, prompt) {
      return {
        ...mutationRequestFields('test.remove', options),
        test_id: yield* requiredInput(testId, { path: '<test-id>', question: 'Test id: ' }, prompt),
      };
    },
    execute: function* ({ request, options }) {
      if (
        !(yield* confirmRemoval({
          request,
          label: `test ${request.test_id}`,
          options,
          context,
        }))
      )
        return;
      yield* runAndRenderTestMutation(request, options, context);
    },
  });

  setMutationHelp(remove, { examples: ['attest test remove smoke --yes'] });
};

export { registerTestResourceCommands };
