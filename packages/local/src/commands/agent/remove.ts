import * as Effect from 'effect/Effect';
import { LocalError } from '../../errors/index.js';
import { candidateFromLoadedProject, loadCommandProject } from '../project/load-command-project.js';

import { findResource } from '../shared/resource-lookup.js';
import { mutationResult } from './agent-mutation.js';
import type { AgentMutationCommandOptions, AgentRequest } from './types.js';

/** Removes an unreferenced agent, or explicitly cascades dependent tests with --cascade. */
const runAgentRemoveCommand = Effect.fn('runAgentRemoveCommand')(function* (
  options: AgentMutationCommandOptions<AgentRequest<'agent.remove'>>,
) {
  const { request } = options;

  const loaded = yield* loadCommandProject({
    project: options.project,
    recover: request.dry_run !== true,
    workingDirectory: options.workingDirectory,
  });

  yield* findResource('agent', loaded.agents, request.agent_id);

  const dependents = loaded.tests.flatMap((test) => {
    const flags = [];

    if (test.agent_id === request.agent_id) flags.push('--agent <other>');
    const writer = test.turn_writer;

    if (writer && 'agent_id' in writer && writer.agent_id === request.agent_id)
      flags.push('--turn-writer-agent <other>');

    return flags.length === 0
      ? []
      : [{ test, command: `attest test edit ${test.id} ${flags.join(' ')}` }];
  });

  if (dependents.length > 0 && request.cascade !== true) {
    const reassignCommands = dependents.map(({ command }) => command);
    const commands = reassignCommands.map((command) => `\`${command}\``);

    return yield* new LocalError('project_invalid', 'Agent is referenced by tests.', {
      path: request.agent_id,
      hint: `Reassign the agent with ${commands.join(', ')}, then retry. Pass \`--cascade\` (\`cascade: true\` in JSON) to delete the dependent tests.`,
      details: {
        dependent_test_ids: dependents.map(({ test }) => test.id),
        reassign_commands: reassignCommands,
      },
    });
  }

  const dependentIds = new Set(dependents.map(({ test }) => test.id));
  const currentResources = candidateFromLoadedProject(loaded);

  const candidate = {
    ...currentResources,
    agents: currentResources.agents.filter(({ id }) => id !== request.agent_id),
    tests: loaded.tests.filter((test) => !dependentIds.has(test.id)),
  };

  const warnings = dependents.map(({ test: { id, cases, datasets } }) => {
    const directCases = `${cases.length} direct case${cases.length === 1 ? '' : 's'}`;

    const attachments =
      datasets.length === 0
        ? ''
        : ` and ${datasets.length} dataset attachment${datasets.length === 1 ? '' : 's'}`;

    return {
      code: 'dependent_test_removed',
      message: `Cascade deletes test ${id} with ${directCases}${attachments}.`,
    };
  });

  return yield* mutationResult({
    agentId: request.agent_id,
    loaded,
    candidate,
    request,
    warnings,
    confirmation: {
      interactive: options.interactive,
      prompt: options.prompt,
      requireExplicit: dependents.length > 0,
    },
  });
});

export { runAgentRemoveCommand };
