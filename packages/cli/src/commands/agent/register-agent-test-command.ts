import * as Effect from 'effect/Effect';
import type { CommandRequest } from '@tasdiq/contracts';
import { COMMAND_REQUEST_SCHEMA_ID } from '@tasdiq/contracts';
import type { Command } from 'commander';

import { TasdiqCliError } from '../../errors/cli-error.js';
import { setMutationHelp } from '../../help/command-help.js';
import {
  addCommonOptions,
  outputFormat,
  type CommonCliOptions,
  promptContext,
} from '../shared/cli-options.js';
import type { CommandContext } from '../shared/command-context.js';
import { readOrBuildRequest } from '../shared/command-request.js';
import { renderCommandResult } from '../shared/command-result.js';
import { localAgent, localTest } from '../shared/local-modules.js';
import { requiredInput } from '../shared/required-input.js';

type TestOptions = CommonCliOptions & {
  fromJson?: string;
  input?: string;
  inputFile?: string;
  record?: boolean;
  watch?: boolean;
};

/** Registers `agent test`, which sends one agent a request and can be cancelled by a signal. */
const registerAgentTestCommand = (agent: Command, context: CommandContext): void => {
  const test = addCommonOptions(
    agent
      .command('test')
      .description('Test one agent: send it one input and show its answer.')
      .argument('[agent-id]', 'agent id'),
  )
    .option('--input <json>', 'test input; text that is not JSON is sent as text')
    .option('--input-file <path|->', 'read test input JSON from a file or stdin')
    .option('--from-json <path|->', 'read one agent.test request')
    .option('--record', 'keep this test as a run')
    .option('--watch', 'show human transport progress')
    .action((agentId: string | undefined, options: TestOptions, leaf: Command) =>
      context.submit(
        Effect.gen(function* () {
          const prompt = promptContext(options, context.interaction, context.signal);
          const { interactive } = prompt;

          if (options.watch === true && !interactive) {
            return yield* Effect.fail(
              new TasdiqCliError('cli_usage', '--watch requires an interactive human terminal.', {
                path: '--watch',
              }),
            );
          }

          const signal = context.signal;

          const request = yield* readOrBuildRequest({
            command: 'agent.test',
            context,
            leaf,
            options,
            build: () =>
              Effect.gen(function* () {
                let request: Extract<CommandRequest, { command: 'agent.test' }> = {
                  schema: COMMAND_REQUEST_SCHEMA_ID,
                  command: 'agent.test',
                  agent_id: yield* requiredInput(
                    agentId,
                    { path: '<agent-id>', question: 'Agent id: ' },
                    prompt,
                  ),
                  input: yield* (yield* localAgent).readAgentTestInput({
                    input: options.input,
                    inputFile: options.inputFile,
                    readStdin: context.interaction.readStdin,
                    workingDirectory: context.workingDirectory,
                  }),
                };

                if (options.record !== undefined) {
                  request = { ...request, record: options.record };
                }

                return request;
              }),
          });

          const { runAgentTestCommand } = yield* localAgent;

          const result = yield* runAgentTestCommand({
            onProgress: (message) => context.io.error(message),
            project: options.project,
            request,
            signal,
            watch: options.watch,
            workingDirectory: context.workingDirectory,
          });

          const { plainTextWarnings } = yield* localTest;

          const warnings = plainTextWarnings({ '--input': options.input });

          context.io.output(
            renderCommandResult('agent.test', outputFormat(options), { ...result, warnings }),
          );
        }),
        { cancellation: 'owned' },
      ),
    );

  setMutationHelp(test, {
    examples: [
      'tasdiq agent test support --input \'{"question":"ping"}\' --output json',
      'tasdiq agent test support --watch',
      'tasdiq agent test support --record --output json',
      'tasdiq agent test --from-json ./agent-test.json --output json',
    ],
    options: {
      input: { conflicts: ['input-file'] },
      'input-file': { conflicts: ['input'] },
      watch: { conflicts: ['output', 'non-interactive'] },
    },
  });
};

export { registerAgentTestCommand };
