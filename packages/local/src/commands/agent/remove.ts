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

  const dependentTests = loaded.tests.filter(
    ({ agent_id, turn_writer }) =>
      agent_id === request.agent_id ||
      (turn_writer && 'agent_id' in turn_writer && turn_writer.agent_id === request.agent_id),
  );

  if (dependentTests.length > 0 && request.cascade !== true) {
    const reassignCommands = dependentTests.map(({ id, agent_id, turn_writer }) => {
      const flags = [];

      if (agent_id === request.agent_id) flags.push('--agent <other>');

      if (turn_writer && 'agent_id' in turn_writer && turn_writer.agent_id === request.agent_id)
        flags.push('--turn-writer-agent <other>');

      return `\`attest test edit ${id} ${flags.join(' ')}\``;
    });

    return yield* new LocalError('project_invalid', 'Agent is referenced by tests.', {
      path: request.agent_id,
      hint: `Reassign the agent with ${reassignCommands.join(', ')}, then retry. Pass \`--cascade\` (\`cascade: true\` in JSON) to delete the dependent tests.`,
      details: { dependent_test_ids: dependentTests.map(({ id }) => id) },
    });
  }

  const dependentIds = new Set(dependentTests.map(({ id }) => id));
  const currentResources = candidateFromLoadedProject(loaded);

  const candidate = {
    ...currentResources,
    agents: currentResources.agents.filter(({ id }) => id !== request.agent_id),
    tests: loaded.tests.filter((test) => !dependentIds.has(test.id)),
  };

  const warnings = dependentTests.map(({ id, cases, datasets }) => {
    const directCases = `${cases.length} direct case${cases.length === 1 ? '' : 's'}`;

    const attachments =
      datasets.length === 0
        ? ''
        : ` and ${datasets.length} dataset attachment${datasets.length === 1 ? '' : 's'}`;

    return `Cascade deletes test ${id} with ${directCases}${attachments}.`;
  });

  return yield* mutationResult({
    loaded,
    candidate,
    request,
    warnings,
    confirmation: {
      interactive: options.interactive,
      prompt: options.prompt,
      requireExplicit: dependentTests.length > 0,
    },
  });
});

export { runAgentRemoveCommand };
