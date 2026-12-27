import type { AgentResource } from './resources/agent.js';

/** Describes why an agent cannot run under the project's eval execution settings. */
const evalAgentCompatibility = (agent: AgentResource, workerCount: number | undefined) => {
  const { transport } = agent;

  if (
    workerCount !== undefined &&
    transport.kind !== 'native_cli' &&
    transport.kind !== 'mapped_cli'
  ) {
    return {
      message: 'Eval worker directories require foreground CLI agents.',
      fields: ['transport', 'kind'],
      hint: 'Use a native_cli or mapped_cli agent or remove the project worker configuration.',
    };
  }

  if (
    workerCount === undefined &&
    (transport.kind === 'native_cli' || transport.kind === 'mapped_cli') &&
    transport.sandbox !== undefined &&
    (transport.sandbox.artifacts?.length ?? 0) > 0 &&
    transport.sandbox.artifact_directory === undefined
  ) {
    return {
      message: 'Sandbox artifacts require eval workers or artifact_directory.',
      fields: ['transport', 'sandbox', 'artifact_directory'],
      hint: 'Configure eval workers or a project-relative artifact directory.',
    };
  }

  return undefined;
};

export { evalAgentCompatibility };
