import type { Command } from 'commander';

import { setMutationHelp } from '../../help/command-help.js';
import {
  addMutationOptions,
  mutationRequestFields,
  outputFormat,
  type MutationCliOptions,
} from '../shared/cli-options.js';
import type { CommandContext } from '../shared/command-context.js';
import { registerMutationAction } from '../shared/command-request.js';
import { renderCommandResult } from '../shared/command-result.js';
import { localAgent } from '../shared/local-modules.js';
import { localPrompt, requiredInput } from '../shared/required-input.js';

type RemoveOptions = MutationCliOptions & { cascade?: boolean };

/** Registers agent rename and removal commands that update project references atomically. */
const registerAgentLifecycleCommands = (agent: Command, context: CommandContext): void => {
  const rename = addMutationOptions(
    agent
      .command('rename')
      .description('Rename an agent and every test reference atomically.')
      .argument('[agent-id]', 'current agent id')
      .argument('[new-id]', 'new agent id'),
  );

  registerMutationAction(rename, context, {
    command: 'agent.rename',
    build: function* ([agentId, newId], options, prompt) {
      return {
        ...mutationRequestFields('agent.rename', options),
        agent_id: yield* requiredInput(
          agentId,
          { path: '<agent-id>', question: 'Agent id: ' },
          prompt,
        ),
        new_id: yield* requiredInput(
          newId,
          { path: '<new-id>', question: 'New agent id: ' },
          prompt,
        ),
      };
    },
    execute: function* ({ request, options, prompt }) {
      const { runAgentRenameCommand } = yield* localAgent;

      const result = yield* runAgentRenameCommand({
        interactive: prompt.interactive,
        project: options.project,
        prompt: localPrompt(prompt),
        request,
        workingDirectory: context.workingDirectory,
      });

      context.io.output(renderCommandResult('agent.rename', outputFormat(options), result));
    },
  });

  setMutationHelp(rename, { examples: ['attest agent rename support support-renamed'] });

  const remove = addMutationOptions(
    agent
      .command('remove')
      .description('Remove an agent resource.')
      .argument('[agent-id]', 'agent id'),
  ).option(
    '--cascade',
    'delete tests and their direct cases, including tests that use this agent only as a turn writer',
  );

  registerMutationAction(remove, context, {
    command: 'agent.remove',
    build: function* ([agentId], options: RemoveOptions, prompt) {
      const request = {
        ...mutationRequestFields('agent.remove', options),
        agent_id: yield* requiredInput(
          agentId,
          { path: '<agent-id>', question: 'Agent id: ' },
          prompt,
        ),
      };

      return options.cascade === undefined ? request : { ...request, cascade: options.cascade };
    },
    execute: function* ({ request, options, prompt }) {
      const { runAgentRemoveCommand } = yield* localAgent;

      const result = yield* runAgentRemoveCommand({
        interactive: prompt.interactive,
        project: options.project,
        prompt: localPrompt(prompt),
        request,
        workingDirectory: context.workingDirectory,
      });

      context.io.output(renderCommandResult('agent.remove', outputFormat(options), result));
    },
  });

  setMutationHelp(remove, {
    examples: [
      'attest agent remove support --dry-run',
      'attest agent remove support --cascade --dry-run',
    ],
  });
};

export { registerAgentLifecycleCommands };
