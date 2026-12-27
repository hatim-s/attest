import * as Effect from 'effect/Effect';
import { parseWithSchemaSync } from '@attest/contracts';
import type { AgentResource, CliWarning, JsonValue, ProjectResources } from '@attest/contracts';
import * as Schema from 'effect/Schema';

import { LocalError } from '../../errors/index.js';
import type { LoadedProject } from '../../project/project-loader/index.js';
import { candidateFromLoadedProject, loadCommandProject } from '../project/load-command-project.js';
import type { CommandResult, MutationResult } from '../shared/command-result.js';
import { confirmationRequired } from '../shared/confirmation-required.js';
import { executeProjectMutation } from '../shared/project-mutation.js';
import type { Prompt } from '../shared/prompt.js';
import { assertNewId } from '../shared/resource-lookup.js';
import type { AgentMutationCommandOptions, AgentMutationRequest, AgentRequest } from './types.js';

type AgentMutationOptions = {
  /** The id the agent has after the mutation, or had before its removal. */
  agentId: string;
  candidate: ProjectResources;
  confirmation: {
    definitionPreview?: JsonValue;
    interactive: boolean;
    nextCommand?: string;
    prompt?: Prompt;
    requireExplicit: boolean;
  };
  loaded: LoadedProject;
  renames?: readonly { from: string; to: string; type: 'agent' }[];
  request: Pick<AgentMutationRequest, 'command' | 'dry_run' | 'if_project_hash' | 'yes'>;
  warnings?: CliWarning[];
};

/** Previews, confirms, and publishes one agent mutation with the rendered semantic diff. */
const mutationResult = Effect.fn('mutationResult')(function* ({
  agentId,
  candidate,
  confirmation,
  loaded,
  renames,
  request,
  warnings,
}: AgentMutationOptions) {
  const renderPreview = (
    preview: Effect.Success<ReturnType<typeof executeProjectMutation>>,
  ): string => {
    const operationLines = preview.diff.operations.map((operation) => {
      const renamed = operation.previous_id === undefined ? '' : ` from ${operation.previous_id}`;
      const changes = operation.changes.map(({ path }) => path).join(', ');

      const references = [
        ...operation.references_added.map(({ id }) => `+ref:${id}`),
        ...operation.references_removed.map(({ id }) => `-ref:${id}`),
      ].join(', ');

      const details = [changes, references].filter((value) => value.length > 0).join('; ');

      return `- ${operation.op} ${operation.resource.type} ${operation.resource.id}${renamed}${details.length === 0 ? '' : ` (${details})`}`;
    });

    return [
      `${request.command} ${request.dry_run === true ? 'preview' : 'changes'}:`,
      ...(operationLines.length === 0 ? ['- no semantic changes'] : operationLines),
      ...preview.diff.warnings.map((warning) => `Warning: ${warning}`),
      ...(confirmation.definitionPreview === undefined
        ? []
        : [`Redacted definition preview: ${JSON.stringify(confirmation.definitionPreview)}`]),
    ].join('\n');
  };

  const result = yield* executeProjectMutation({
    loaded,
    request,
    mutation: { candidate, renames, warnings: warnings?.map(({ message }) => message) },
    confirm: (preview) =>
      Effect.gen(function* () {
        if (request.yes === true) return;
        const previewText = renderPreview(preview);

        if (confirmation.interactive === true && confirmation.prompt !== undefined) {
          const answer = (yield* confirmation.prompt(
            `${previewText}\nApply these changes? [y/N]: `,
          )).trim();

          if (!/^y(?:es)?$/iu.test(answer)) {
            return yield* new LocalError('cancelled', 'Project mutation was not confirmed.');
          }
        } else if (confirmation.requireExplicit === true) {
          return yield* confirmationRequired(
            `Removing agent ${agentId} also changes other resources, so it needs confirmation.`,
            { operations: parseWithSchemaSync(Schema.Json, preview.diff.operations) },
          );
        }
      }),
  });

  const mutationPayload: MutationResult = {
    committed: result.committed,
    dry_run: request.dry_run === true,
    resource: { type: 'agent', id: agentId },
    operations: result.diff.operations,
  };

  if (confirmation.definitionPreview !== undefined) {
    mutationPayload.import_preview = confirmation.definitionPreview;
  }

  if (!(request.dry_run === true || confirmation.nextCommand === undefined)) {
    mutationPayload.next_command = confirmation.nextCommand;
  }

  return {
    operation: 'mutation' as const,
    projectHashAfter: result.projectHashAfter,
    projectHashBefore: result.projectHashBefore,
    result: mutationPayload,
    warnings,
  } satisfies CommandResult<'mutation', MutationResult>;
});

/** Adds a validated agent to the candidate shared by add and import commands. */
const insertAgentResource = Effect.fn('insertAgentResource')(function* (
  options: AgentMutationCommandOptions<AgentRequest<'agent.add' | 'agent.import'>>,
  agent: AgentResource,
  definitionPreview: JsonValue | undefined,
) {
  const { request } = options;

  const loaded = yield* loadCommandProject({
    project: options.project,
    recover: request.dry_run !== true,
    workingDirectory: options.workingDirectory,
  });

  yield* assertNewId('agent', loaded.agents, agent.id);
  const candidate = candidateFromLoadedProject(loaded);

  return yield* mutationResult({
    agentId: agent.id,
    loaded,
    candidate: { ...candidate, agents: [...candidate.agents, agent] },
    request,
    confirmation: {
      definitionPreview,
      interactive: options.interactive,
      nextCommand: `attest agent test ${agent.id}`,
      prompt: options.prompt,
      requireExplicit: false,
    },
  });
});

export { insertAgentResource, mutationResult };
