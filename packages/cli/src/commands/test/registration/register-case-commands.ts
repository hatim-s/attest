import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import { isJsonObject, isString, type JsonValue } from '@attest/contracts';
import type { Command } from 'commander';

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
import { runGuidedImport } from './dataset-import-flow.js';
import {
  IMPORT_CONSTRAINTS,
  addImportOptions,
  importRequestFields,
  type ImportCliOptions,
} from './import-options.js';
import { registerTestMutationAction, runAndRenderTestMutation } from './run-test-mutation.js';

type CaseAddOptions = MutationCliOptions & {
  expected?: string;
  folder?: string;
  input?: string;
  params?: string;
  tag?: string[];
  turn?: string[];
};

/** Case fields authored in JSON before validating the params object and generated id policy. */
type AuthoredCaseDraft = {
  input: JsonValue;
  id?: string;
  expected?: JsonValue;
  params?: JsonValue;
  tags?: string[];
  folder?: string;
  story?: { turns: JsonValue[] };
};

/** Reads the --turn values. The example in an error has an id that no other turn uses. */
const readTurns = Effect.fn('readTurns')(function* (turns: readonly string[]) {
  const { parseJsonFlag } = yield* localTest;

  const readable = yield* Effect.forEach(turns, (turn) =>
    Effect.option(parseJsonFlag(turn, '--turn', '{}')),
  );

  const usedIds = readable.flatMap((turn) =>
    Option.isSome(turn) && isJsonObject(turn.value) && isString(turn.value.id)
      ? [turn.value.id]
      : [],
  );

  let number = 1;

  while (usedIds.includes(`follow-up-${number}`)) number += 1;

  return yield* Effect.forEach(turns, (turn) =>
    parseJsonFlag(turn, '--turn', `{"id":"follow-up-${number}","input":"your text"}`),
  );
});

/** Registers direct case authoring, import, and inspection commands. */
const registerTestCaseCommands = (test: Command, context: CommandContext): void => {
  const testCase = test.command('case').description('Author direct test cases.');

  const caseAdd = addMutationOptions(testCase.command('add').description('Add one direct case.'))
    .argument('[test-id]', 'test id')
    .argument('[case-id]', 'case id; made from the content when omitted')
    .option('--input <json>', 'case input; text that is not JSON is read as text')
    .option('--expected <json>', 'expected value; text that is not JSON is read as text')
    .option('--params <json>', 'optional params object JSON')
    .option('--folder <folder>', 'logical case folder, such as billing/refunds')
    .option('--tag <tag>', 'case tag', collect)
    .option('--turn <json>', 'authored or generated story turn', collect);

  registerTestMutationAction(caseAdd, context, {
    command: 'test.case.add',
    build: function* ([testId, caseId], options: CaseAddOptions, prompt) {
      const { parseJsonFlag, readValueFlag, validateCommandRequest } = yield* localTest;

      const inputText = yield* requiredInput(
        options.input,
        { path: '--input', question: 'Case input, JSON or text: ' },
        prompt,
      );

      const input = yield* readValueFlag(inputText, '--input');
      const authoredCase: AuthoredCaseDraft = { input };

      if (caseId !== undefined) authoredCase.id = caseId;

      if (options.expected !== undefined)
        authoredCase.expected = yield* readValueFlag(options.expected, '--expected');

      if (options.params !== undefined)
        authoredCase.params = yield* parseJsonFlag(
          options.params,
          '--params',
          '{"name":"your text"}',
        );

      if (options.tag !== undefined) authoredCase.tags = options.tag;

      if (options.folder !== undefined) authoredCase.folder = options.folder;

      if (options.turn !== undefined) {
        authoredCase.story = { turns: yield* readTurns(options.turn) };
      }

      return yield* validateCommandRequest('test.case.add', {
        ...mutationRequestFields('test.case.add', options),
        test_id: yield* requiredInput(testId, { path: '<test-id>', question: 'Test id: ' }, prompt),
        case: authoredCase,
      });
    },
    execute: function* ({ request, options }) {
      const { plainTextWarnings } = yield* localTest;

      const warnings = plainTextWarnings({
        '--input': options.input,
        '--expected': options.expected,
      });

      yield* runAndRenderTestMutation(request, options, context, warnings);
    },
  });

  setMutationHelp(caseAdd, {
    examples: [
      'attest test case add smoke refund --input "refund policy" --expected "30 days"',
      'attest test case add smoke --input \'{"question":"ping"}\'',
    ],
  });

  const caseImport = addImportOptions(
    testCase.command('import').description('Import mapped CSV, JSON, or JSONL direct cases.'),
  )
    .argument('[test-id]', 'test id')
    .argument('[source]', 'CSV/JSON/JSONL path or -');

  registerTestMutationAction(caseImport, context, {
    command: 'test.case.import',
    build: function* ([testId, source], options: ImportCliOptions, prompt) {
      return {
        ...mutationRequestFields('test.case.import', options),
        test_id: yield* requiredInput(testId, { path: '<test-id>', question: 'Test id: ' }, prompt),
        source: yield* requiredInput(
          source,
          { path: '<source>', question: 'CSV/JSON/JSONL source: ' },
          prompt,
        ),
        import: importRequestFields(options),
      };
    },
    execute: function* ({ request, options, prompt }) {
      if (prompt.interactive && request.yes !== true && request.dry_run !== true) {
        return yield* runGuidedImport(request, options, context);
      }

      yield* runAndRenderTestMutation(request, options, context);
    },
  });

  setMutationHelp(caseImport, {
    examples: [
      'attest test case import smoke ./cases.jsonl',
      'attest test case import smoke ./cases.csv --map input.question=prompt --key external_id',
      'attest test case import smoke - --format jsonl --output json',
      'attest test case import --from-json ./import.json --output json',
    ],
    constraints: IMPORT_CONSTRAINTS,
  });

  const list = addCommonOptions(testCase.command('list').description('List direct cases.'))
    .argument('[test-id]', 'test id')
    .action((testId: string | undefined, options: CommonCliOptions) =>
      context.submit(
        Effect.gen(function* () {
          const id = yield* requiredInput(
            testId,
            { path: '<test-id>', question: 'Test id: ' },
            promptContext(options, context.interaction, context.signal),
          );

          const { runTestCaseListCommand } = yield* localTest;

          const result = yield* runTestCaseListCommand({
            project: options.project,
            testId: id,
            workingDirectory: context.workingDirectory,
          });

          context.io.output(renderCommandResult('test.case.list', outputFormat(options), result));
        }),
      ),
    );

  setCliCommandHelpMetadata(list, { examples: ['attest test case list smoke'] });

  const show = addCommonOptions(testCase.command('show').description('Show one direct case.'))
    .argument('[test-id]', 'test id')
    .argument('[case-id]', 'direct case id')
    .action((testId: string | undefined, caseId: string | undefined, options: CommonCliOptions) =>
      context.submit(
        Effect.gen(function* () {
          const prompt = promptContext(options, context.interaction, context.signal);

          const resolvedTestId = yield* requiredInput(
            testId,
            { path: '<test-id>', question: 'Test id: ' },
            prompt,
          );

          const resolvedCaseId = yield* requiredInput(
            caseId,
            { path: '<case-id>', question: 'Case id: ' },
            prompt,
          );

          const { runTestCaseShowCommand } = yield* localTest;

          const result = yield* runTestCaseShowCommand({
            caseId: resolvedCaseId,
            project: options.project,
            testId: resolvedTestId,
            workingDirectory: context.workingDirectory,
          });

          context.io.output(renderCommandResult('test.case.show', outputFormat(options), result));
        }),
      ),
    );

  setCliCommandHelpMetadata(show, { examples: ['attest test case show smoke refund-basic'] });

  const caseRename = addMutationOptions(
    testCase.command('rename').description('Rename a direct case.'),
  )
    .argument('[test-id]', 'test id')
    .argument('[case-id]', 'direct case id')
    .argument('[new-id]', 'new direct case id');

  registerTestMutationAction(caseRename, context, {
    command: 'test.case.rename',
    build: function* ([testId, caseId, newId], options, prompt) {
      return {
        ...mutationRequestFields('test.case.rename', options),
        test_id: yield* requiredInput(testId, { path: '<test-id>', question: 'Test id: ' }, prompt),
        case_id: yield* requiredInput(caseId, { path: '<case-id>', question: 'Case id: ' }, prompt),
        new_id: yield* requiredInput(
          newId,
          { path: '<new-id>', question: 'New case id: ' },
          prompt,
        ),
      };
    },
  });

  setMutationHelp(caseRename, {
    examples: ['attest test case rename smoke old-case new-case'],
  });

  const caseRemove = addMutationOptions(
    testCase.command('remove').description('Remove a direct case.'),
  )
    .argument('[test-id]', 'test id')
    .argument('[case-id]', 'direct case id');

  registerTestMutationAction(caseRemove, context, {
    command: 'test.case.remove',
    build: function* ([testId, caseId], options, prompt) {
      return {
        ...mutationRequestFields('test.case.remove', options),
        test_id: yield* requiredInput(testId, { path: '<test-id>', question: 'Test id: ' }, prompt),
        case_id: yield* requiredInput(caseId, { path: '<case-id>', question: 'Case id: ' }, prompt),
      };
    },
    execute: function* ({ request, options }) {
      if (
        !(yield* confirmRemoval({
          request,
          label: `case ${request.case_id}`,
          options,
          context,
        }))
      )
        return;
      yield* runAndRenderTestMutation(request, options, context);
    },
  });

  setMutationHelp(caseRemove, {
    examples: ['attest test case remove smoke old-case --yes'],
  });
};

export { registerTestCaseCommands };
