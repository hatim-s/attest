import { streamFormatSchema } from '@tasdiq/contracts';
import * as Exit from 'effect/Exit';
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import type { CommandRequest } from '@tasdiq/contracts';
import type { CurlImportFields } from '@tasdiq/local/agent';
import { Option, type Command } from 'commander';

import { TasdiqCliError } from '../../errors/cli-error.js';
import { optionFlag } from '../../errors/caller-path.js';
import { setMutationHelp } from '../../help/command-help.js';
import {
  addMutationOptions,
  collect,
  HELP_OPTION,
  isSharedOption,
  mutationRequestFields,
  outputFormat,
  type MutationCliOptions,
  promptContext,
} from '../shared/cli-options.js';
import type { CommandContext } from '../shared/command-context.js';
import { localAgent } from '../shared/local-modules.js';
import { readJsonRequest } from '../shared/command-request.js';
import { renderCommandResult } from '../shared/command-result.js';
import { localPrompt, requiredInput } from '../shared/required-input.js';
import {
  isCurlMappingError,
  promptBodyMappings,
  promptCurlImportFields,
  type CurlFlags,
} from './guided-agent-import.js';

type ImportOptions = MutationCliOptions &
  Omit<CurlFlags, 'agentId' | 'dryRun' | 'expectedProjectHash' | 'source' | 'yes'> & {
    as?: string;
    replace?: boolean;
    type?: 'curl' | 'json';
  };

/** What a JSON import reads besides the options every command has. */
const JSON_IMPORT_OPTIONS: ReadonlySet<string> = new Set(['type', 'as', 'name', 'replace']);

/** Refuses the options that describe a cURL request, which a JSON agent file would ignore. */
const assertJsonImportOptions = Effect.fn('assertJsonImportOptions')(function* (command: Command) {
  const flags = command.options
    .filter(
      (option) =>
        command.getOptionValueSource(option.attributeName()) === 'cli' &&
        !isSharedOption(option) &&
        !JSON_IMPORT_OPTIONS.has(option.name()),
    )
    .map(optionFlag);

  if (flags.length === 0) return;

  return yield* new TasdiqCliError(
    'cli_usage',
    `This source is read as JSON, which does not take ${flags.join(', ')}.`,
    {
      path: flags[0],
      hint: 'Pass --type curl if the source holds a cURL command. A JSON agent file holds these settings itself.',
    },
  );
});

/** Guided imports re-ask for body mappings this many times before failing. */
const MAX_IMPORT_ATTEMPTS = 3;

/** Registers `agent import` for a canonical JSON resource or a mapped cURL request. */
const registerAgentImportCommand = (agent: Command, context: CommandContext): void => {
  const importCommand = agent
    .command('import')
    .description('Import one canonical JSON resource or safely mapped cURL request.')
    .argument('[source]', 'agent JSON file or URL, cURL file, or - for stdin')
    .optionsGroup('What to import:')
    .addOption(
      new Option(
        '--type <type>',
        'what the source holds; without it, a .curl file is curl and anything else is json',
      ).choices(['json', 'curl']),
    )
    .option('--as <agent-id>', 'imported agent id')
    .optionsGroup('Secrets in a cURL request:')
    .option('--bearer-env <source>', 'read the bearer token from an environment variable')
    .option(
      '--header-env <header=source>',
      'replace a captured header with an env reference',
      collect,
    )
    .option(
      '--query-env <query=source>',
      'replace a captured query value with an env reference',
      collect,
    )
    .option(
      '--allow-literal <name>',
      'keep a captured value that is not a secret although its name looks like one; repeatable',
      collect,
    )
    .optionsGroup('Mapping the request and reply:')
    .option(
      '--map-body <target=input>',
      'body field to fill from the case input: /question= sends the whole input, /question=/name one field of it; repeatable',
      collect,
    )
    .addOption(
      new Option('--stream-format <format>', 'import a streaming endpoint').choices(
        streamFormatSchema.literals,
      ),
    )
    .option(
      '--response-pointer <pointer>',
      'field of the reply that holds the answer (default /answer)',
    )
    .option('--error-pointer <pointer>', 'field of the reply that holds an error')
    .option('--trace-pointer <pointer>', 'field of the reply that holds a trace')
    .option('--remote-job-id-pointer <pointer>', 'foreign response job-id evidence pointer')
    .optionsGroup('Polling:')
    .option('--poll-job-id-pointer <pointer>', 'submission job-id JSON Pointer')
    .option('--poll-status-url-pointer <pointer>', 'submission status-URL JSON Pointer')
    .option('--poll-status-url-template <url>', 'same-origin status URL with {{job_id}}')
    .option('--poll-status-pointer <pointer>', 'polled status JSON Pointer')
    .option('--poll-success <json>', 'terminal success JSON value', collect)
    .option('--poll-failure <json>', 'terminal failure JSON value', collect)
    .option('--poll-minimum-interval <duration>', 'minimum polling interval')
    .option('--poll-maximum-interval <duration>', 'maximum polling interval')
    .option('--idempotency-header <name>', 'stable submission idempotency header')
    .optionsGroup('Timeouts, retries and limits:')
    .option('--connect-timeout <duration>', 'DNS/connect timeout')
    .option('--first-byte-timeout <duration>', 'response-header timeout')
    .option('--body-timeout <duration>', 'response body idle timeout')
    .option('--attempt-timeout <duration>', 'whole direct or polling attempt timeout')
    .option('--retries <count>', 'safe transport retry count')
    .option('--retry-delay <duration>', 'fixed transport retry delay')
    .option('--request-cap-bytes <bytes>', 'maximum materialized request bytes')
    .option('--response-cap-bytes <bytes>', 'maximum response body bytes')
    .optionsGroup('Saving and output:')
    .option('--name <name>', 'override the imported display name')
    .option('--replace', 'replace the definition, reset omitted fields, and keep test references');

  addMutationOptions(importCommand)
    .helpOption(...HELP_OPTION)
    .action((source: string | undefined, options: ImportOptions, command: Command) =>
      context.submit(
        Effect.gen(function* () {
          const prompt = promptContext(options, context.interaction, context.signal);
          const { interactive } = prompt;

          const {
            CURL_MAPPING_DIAGNOSTICS,
            createCurlImportRequest,
            readCurlDocument,
            runAgentImportCommand,
            validateCommandRequest,
          } = yield* localAgent;

          const runImport = (
            request: Parameters<typeof runAgentImportCommand>[0]['request'],
            sourceText?: string,
          ) =>
            Effect.gen(function* () {
              const result = yield* runAgentImportCommand({
                interactive,
                project: options.project,
                prompt: localPrompt(prompt),
                readStdin: context.interaction.readStdin,
                request,
                sourceText,
                workingDirectory: context.workingDirectory,
              });

              context.io.output(renderCommandResult('agent.import', outputFormat(options), result));
            });

          if (options.fromJson !== undefined) {
            yield* runImport(
              yield* readJsonRequest({
                command: 'agent.import',
                context,
                leaf: command,
                fromJson: options.fromJson,
              }),
            );

            return;
          }

          const importSource = yield* requiredInput(
            source,
            { path: '<source>', question: 'Agent import source: ' },
            prompt,
          );

          const importId = yield* requiredInput(
            options.as,
            { path: '--as', question: 'Imported agent id: ' },
            prompt,
          );

          if ((options.type ?? (/\.curl$/iu.test(importSource) ? 'curl' : 'json')) === 'json') {
            yield* assertJsonImportOptions(command);

            let request: Extract<CommandRequest, { command: 'agent.import' }> = {
              ...mutationRequestFields('agent.import', options),
              replace: options.replace,
              source: importSource,
              source_type: 'json',
              agent_id: importId,
            };

            if (options.name !== undefined) request = { ...request, name: options.name };
            yield* runImport(yield* validateCommandRequest('agent.import', request));

            return;
          }

          const curlSource = yield* readCurlDocument(
            importSource,
            context.workingDirectory,
            context.interaction.readStdin,
          );

          let fields: CurlImportFields = yield* promptCurlImportFields(
            {
              ...options,
              agentId: importId,
              expectedProjectHash: options.ifProjectHash,
              source: importSource,
            },
            curlSource,
            prompt,
          );

          for (let attempt = 1; ; attempt += 1) {
            const attempted = yield* Effect.exit(
              Effect.gen(function* () {
                yield* runImport(yield* createCurlImportRequest(fields), curlSource);
              }),
            );

            if (Exit.isSuccess(attempted)) return;
            const error = Cause.squash(attempted.cause);

            if (
              !interactive ||
              attempt === MAX_IMPORT_ATTEMPTS ||
              !isCurlMappingError(error, CURL_MAPPING_DIAGNOSTICS)
            ) {
              return yield* Effect.failCause(attempted.cause);
            }

            fields = {
              ...fields,
              mapBody: yield* promptBodyMappings(prompt),
            };
          }
        }),
      ),
    );

  setMutationHelp(importCommand, {
    constraints: [
      'Fields are JSON pointers such as /question here. Only `tasdiq agent add` takes {{input/question}}.',
    ],
    examples: [
      'tasdiq agent import ./agent.json --type json --as support',
      'tasdiq agent import request.curl --as support --map-body /question=',
      'tasdiq agent import request.curl --as support --map-body /prompt=/question --response-pointer /reply/text',
      'tasdiq agent import --from-json ./agent-import.json --output json',
    ],
    options: {
      'poll-status-url-pointer': { conflicts: ['poll-status-url-template'] },
      'poll-status-url-template': { conflicts: ['poll-status-url-pointer'] },
    },
  });
};

export { registerAgentImportCommand };
