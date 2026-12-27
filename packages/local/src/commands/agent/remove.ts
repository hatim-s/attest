import * as Effect from 'effect/Effect';
import { LocalError } from '../../errors/index.js';
import { candidateFromLoadedProject, loadCommandProject } from '../project/load-command-project.js';

import { findResource } from '../shared/resource-lookup.js';
import { mutationResult } from './agent-mutation.js';
import type { AgentMutationCommandOptions, AgentRequest } from './types.js';

/** Removes an unreferenced agent, or explicitly cascades dependent tests with --detach. */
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

  if (dependentTests.length > 0 && request.detach !== true) {
    return yield* new LocalError('project_invalid', 'Agent is referenced by tests.', {
      path: request.agent_id,
      hint: 'Rename the reference, remove the dependent tests, or pass `--detach` to cascade them.',
      details: { dependent_test_ids: dependentTests.map(({ id }) => id) },
    });
  }

  const currentResources = candidateFromLoadedProject(loaded);

  const candidate = {
    ...currentResources,
    agents: currentResources.agents.filter(({ id }) => id !== request.agent_id),
    tests: loaded.tests.filter((test) => !dependentTests.includes(test)),
  };

  const warnings =
    dependentTests.length === 0
      ? undefined
      : [
          {
            code: 'dependent_tests_removed',
            message: `Removes the tests that use the agent: ${dependentTests.map(({ id }) => id).join(', ')}.`,
          },
        ];

  return yield* mutationResult({
    agentId: request.agent_id,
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
