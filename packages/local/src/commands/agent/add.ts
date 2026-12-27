import * as Effect from 'effect/Effect';
import { redactAgentResource } from '../show/redact-resource.js';
import { validateNativeAgentResource } from './authoring/resource-validation.js';
import { saveAgentResource } from './agent-mutation.js';
import type { AgentMutationCommandOptions, AgentRequest } from './types.js';

/** Adds one agent resource through the shared transactional project writer. */
const runAgentAddCommand = Effect.fn('runAgentAddCommand')(function* (
  options: AgentMutationCommandOptions<AgentRequest<'agent.add'>>,
) {
  const { request } = options;
  yield* validateNativeAgentResource(request.agent);

  const preview =
    request.agent.transport.kind === 'websocket' ? redactAgentResource(request.agent) : undefined;

  return yield* saveAgentResource(options, request.agent, preview);
});

export { runAgentAddCommand };
