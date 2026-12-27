import * as Effect from 'effect/Effect';
import { isString, mapsInput, parseWithSchemaSync } from '@attest/contracts';
import type {
  AgentResource,
  ChangeResult,
  CliWarning,
  JsonValue,
  ProjectResources,
} from '@attest/contracts';
import * as Schema from 'effect/Schema';
import { REDACTED } from '@attest/executor/invoke';
import { dirname, isAbsolute, resolve } from 'node:path';

import { LocalError } from '../../errors/index.js';
import type { LoadedProject } from '../../project/project-loader/index.js';
import { candidateFromLoadedProject, loadCommandProject } from '../project/load-command-project.js';
import type { CommandResult } from '../shared/command-result.js';
import { confirmationRequired } from '../shared/confirmation-required.js';
import { nextCommand } from '../shared/next-command.js';
import { executeProjectMutation } from '../shared/project-mutation.js';
import type { Prompt } from '../shared/prompt.js';
import { upsertDefinition } from '../shared/resource-lookup.js';
import { caseInputMappingWarning, importedInputRepair } from './authoring/case-input-mapping.js';
import { curlImportCommand } from './curl-import-command.js';
import { createBaseEnvironment } from './adapter/resolve-native-agent.js';
import { executableExists, inspectNativeCommand } from './adapter/native-command-paths.js';
import type { AgentMutationCommandOptions, AgentMutationRequest, AgentRequest } from './types.js';

type AgentMutationOptions = {
  /** The id the agent has after the mutation, or had before its removal. */
  agentId: string;
  candidate: ProjectResources;
  confirmation: {
    definitionPreview?: JsonValue;
    interactive: boolean;
    prompt?: Prompt;
    requireExplicit: boolean;
  };
  loaded: LoadedProject;
  renames?: readonly { from: string; to: string; type: 'agent' }[];
  request: Pick<AgentMutationRequest, 'command' | 'dry_run' | 'if_project_hash' | 'yes'>;
  warnings?: CliWarning[];
  notes?: readonly string[];
  /** The next step, when the agent needs a repair before the usual one makes sense. */
  repairCommand?: string;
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
  notes,
  repairCommand,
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
      ...(notes ?? []).map((note) => `Note: ${note}`),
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

  const resource = { type: 'agent' as const, id: agentId };

  let changeResult: ChangeResult = {
    committed: result.committed,
    dry_run: request.dry_run === true,
    resource,
    operations: result.diff.operations,
  };

  if (notes !== undefined && notes.length > 0) changeResult = { ...changeResult, notes };

  if (confirmation.definitionPreview !== undefined)
    changeResult = { ...changeResult, definition_preview: confirmation.definitionPreview };

  if (request.dry_run !== true)
    changeResult = {
      ...changeResult,
      next_command: repairCommand ?? nextCommand(candidate, resource),
    };

  return {
    operation: 'mutation' as const,
    projectHashAfter: result.projectHashAfter,
    projectHashBefore: result.projectHashBefore,
    result: changeResult,
    warnings,
  } satisfies CommandResult<'mutation', ChangeResult>;
});

/** Describes local native startup without reading runtime credentials or running the agent. */
const nativeStartupNotes = Effect.fn('agent.nativeStartupNotes')(function* (
  transport: Extract<AgentResource['transport'], { kind: 'native_cli' | 'mapped_cli' }>,
  projectRoot: string,
  redactedPositions: readonly number[] = [],
) {
  const cwd = isString(transport.cwd) ? resolve(projectRoot, transport.cwd) : undefined;
  const { argv, missingScript } = yield* inspectNativeCommand(transport.argv, projectRoot, cwd);

  const notes =
    transport.cwd === undefined
      ? [
          'The agent starts in the project folder. Cases running at the same time share it. Use --fresh-cwd if the agent writes files.',
        ]
      : [];

  const warnings: CliWarning[] = [];

  if (!argv[0].includes('{{') && (isAbsolute(argv[0]) || transport.env?.PATH === undefined)) {
    const found = yield* Effect.promise(() =>
      executableExists(
        argv[0].includes('/') ? resolve(cwd ?? projectRoot, argv[0]) : argv[0],
        createBaseEnvironment().PATH,
      ),
    );

    if (!found)
      warnings.push({
        code: 'executable_not_found',
        message: 'The executable could not be found at its path or on PATH.',
      });
  }

  if (missingScript !== undefined) {
    const redacted = redactedPositions.includes(1);
    const script = redacted ? REDACTED : transport.argv[1];
    const directory = redacted ? (cwd ?? projectRoot) : dirname(missingScript);

    warnings.push({
      code: 'script_not_found',
      message: `The script ${JSON.stringify(script)} could not be found from ${JSON.stringify(directory)}.`,
    });
  }

  return { notes, warnings };
});

const describePointer = (pointer: string): string =>
  pointer === '' ? 'the whole' : `the \`${pointer}\` field`;

/** Adds a validated agent to the candidate shared by add and import commands. */
const saveAgentResource = Effect.fn('saveAgentResource')(function* (
  options: AgentMutationCommandOptions<AgentRequest<'agent.add' | 'agent.import'>>,
  agent: AgentResource,
  definitionPreview: JsonValue | undefined,
  importWarnings: readonly CliWarning[] = [],
) {
  const { request } = options;

  const loaded = yield* loadCommandProject({
    project: options.project,
    recover: request.dry_run !== true,
    workingDirectory: options.workingDirectory,
  });

  const candidate = candidateFromLoadedProject(loaded);
  const agents = yield* upsertDefinition('agent', candidate.agents, agent, request.replace);

  const startup =
    request.command === 'agent.add' &&
    (agent.transport.kind === 'native_cli' || agent.transport.kind === 'mapped_cli') &&
    agent.transport.sandbox === undefined
      ? yield* nativeStartupNotes(agent.transport, loaded.root, agent.redaction?.argv_positions)
      : { notes: [], warnings: [] };

  const { transport } = agent;

  if (
    transport.kind === 'mapped_cli' &&
    !transport.argv.some(mapsInput) &&
    !mapsInput(transport.stdin)
  )
    startup.notes.push(
      'Case input goes to stdin as text for strings and as JSON for other values.',
    );

  // The import fills in `/answer` when no pointer was given, so the result says what it reads.
  if (
    (transport.kind === 'http' || transport.kind === 'polling') &&
    request.command === 'agent.import'
  )
    startup.notes.push(
      `The answer is read from ${describePointer(transport.extraction.result_pointer)} of the reply. To change it, import again with --response-pointer and --replace.`,
    );

  const warnings = [...importWarnings, ...startup.warnings];

  const repair =
    request.command === 'agent.import' && request.source_type === 'curl'
      ? importedInputRepair(transport, (mapBody) =>
          curlImportCommand(request, { mapBody, project: options.project }),
        )
      : undefined;

  const mappingWarning = repair?.warning ?? caseInputMappingWarning(transport);

  if (mappingWarning !== undefined)
    warnings.push({ code: 'case_input_not_mapped', message: mappingWarning });

  return yield* mutationResult({
    agentId: agent.id,
    loaded,
    candidate: { ...candidate, agents },
    request,
    warnings,
    notes: startup.notes,
    repairCommand: repair?.command,
    confirmation: {
      definitionPreview,
      interactive: options.interactive,
      prompt: options.prompt,
      requireExplicit: false,
    },
  });
});

export { saveAgentResource, mutationResult };
