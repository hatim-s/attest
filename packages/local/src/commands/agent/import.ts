import * as Effect from 'effect/Effect';
import type { AgentResource, CliWarning, JsonValue } from '@attest/contracts';

import { discoverProject } from '../../project/discover-project.js';
import { redactAgentResource } from '../show/redact-resource.js';
import {
  createImportedCurlAgentResource,
  readCurlDocument,
  readImportedAgentResource,
} from './authoring/resource-import.js';
import { saveAgentResource } from './agent-mutation.js';
import type { CurlImportPreview } from './curl-parser.js';
import type { AgentImportCommandOptions, AgentRequest } from './types.js';

type ImportedCurlPreview = {
  request: CurlImportPreview;
  extraction?: Extract<AgentRequest<'agent.import'>, { extraction: object }>['extraction'];
  polling?: Extract<AgentRequest<'agent.import'>, { polling: object }>['polling'];
};

type ImportedAgent = {
  agent: AgentResource;
  preview?: JsonValue;
  warnings: readonly CliWarning[];
};

/** Builds the imported agent and the redacted preview shown before confirmation. */
const importAgentResource = Effect.fn('importAgentResource')(function* (
  request: AgentRequest<'agent.import'>,
  options: AgentImportCommandOptions,
) {
  if (request.source_type === 'json') {
    const agent = yield* readImportedAgentResource(
      request.source,
      request.agent_id,
      request.name,
      options.workingDirectory,
      options.readStdin,
    );

    return {
      agent,
      preview: agent.transport.kind === 'websocket' ? redactAgentResource(agent) : undefined,
      warnings: [],
    } satisfies ImportedAgent;
  }

  const curlSource =
    options.sourceText ??
    (yield* readCurlDocument(request.source, options.workingDirectory, options.readStdin));

  const { root } = yield* discoverProject({
    project: options.project,
    workingDirectory: options.workingDirectory,
  });

  const imported = yield* createImportedCurlAgentResource(request, curlSource, root);

  const preview: ImportedCurlPreview = {
    request: imported.preview,
  };

  if ('extraction' in request) preview.extraction = request.extraction;

  if ('polling' in request) {
    preview.polling = request.polling;
  }

  return {
    agent: imported.agent,
    preview,
    warnings: imported.warnings,
  } satisfies ImportedAgent;
});

/** Imports one canonical JSON resource or inert cURL mapping without retaining source contents. */
const runAgentImportCommand = Effect.fn('runAgentImportCommand')(function* (
  options: AgentImportCommandOptions,
) {
  const { request } = options;
  const { agent, preview, warnings } = yield* importAgentResource(request, options);

  return yield* saveAgentResource(options, agent, preview, warnings);
});

export { runAgentImportCommand };
