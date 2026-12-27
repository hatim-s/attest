import * as Effect from 'effect/Effect';
import { candidateFromLoadedProject, loadCommandProject } from '../project/load-command-project.js';

import { assertNewId, findResource } from '../shared/resource-lookup.js';
import { mutationResult } from './agent-mutation.js';
import type { AgentMutationCommandOptions, AgentRequest } from './types.js';

/** Renames an agent and every test reference in one atomic transaction. */
const runAgentRenameCommand = Effect.fn('runAgentRenameCommand')(function* (
  options: AgentMutationCommandOptions<AgentRequest<'agent.rename'>>,
) {
  const { request } = options;

  const loaded = yield* loadCommandProject({
    project: options.project,
    recover: request.dry_run !== true,
    workingDirectory: options.workingDirectory,
  });

  const current = yield* findResource('agent', loaded.agents, request.agent_id);

  yield* assertNewId('agent', loaded.agents, request.new_id);

  const currentResources = candidateFromLoadedProject(loaded);

  const candidate = {
    ...currentResources,
    agents: currentResources.agents.map((agent) =>
      agent.id === current.id ? { ...agent, id: request.new_id } : agent,
    ),
    tests: currentResources.tests.map((test) => ({
      ...test,
      agent_id: test.agent_id === current.id ? request.new_id : test.agent_id,
      turn_writer:
        test.turn_writer &&
        'agent_id' in test.turn_writer &&
        test.turn_writer.agent_id === current.id
          ? { agent_id: request.new_id }
          : test.turn_writer,
    })),
  };

  return yield* mutationResult({
    agentId: request.new_id,
    loaded,
    candidate,
    request,
    renames: [{ from: request.agent_id, to: request.new_id, type: 'agent' as const }],
    confirmation: {
      interactive: options.interactive,
      nextCommand: `attest agent test ${request.new_id}`,
      prompt: options.prompt,
      requireExplicit: false,
    },
  });
});

export { runAgentRenameCommand };
