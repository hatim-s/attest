import * as Effect from 'effect/Effect';
import { mapsCliInput, parseWithSchemaSync } from '@attest/contracts';
import type { AgentResource, JsonValue, ProjectResources } from '@attest/contracts';
import * as Schema from 'effect/Schema';
import { REDACTED } from '@attest/executor/invoke';
import { dirname, isAbsolute, resolve } from 'node:path';

import { LocalError } from '../../errors/index.js';
import type { LoadedProject } from '../../project/project-loader/index.js';
import { candidateFromLoadedProject, loadCommandProject } from '../project/load-command-project.js';
import type { CommandResult, MutationResult } from '../shared/command-result.js';
import { executeProjectMutation } from '../shared/project-mutation.js';
import type { Prompt } from '../shared/prompt.js';
import { upsertDefinition } from '../shared/resource-lookup.js';
import { caseInputMappingWarning } from './authoring/case-input-mapping.js';
import { createBaseEnvironment } from './adapter/resolve-native-agent.js';
import { executableExists, inspectNativeCommand } from './adapter/native-command-paths.js';
import type { AgentMutationCommandOptions, AgentMutationRequest, AgentRequest } from './types.js';

type AgentMutationOptions = {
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
  warnings?: readonly string[];
  notes?: readonly string[];
};

/** Previews, confirms, and publishes one agent mutation with the rendered semantic diff. */
const mutationResult = Effect.fn('mutationResult')(function* ({
  candidate,
  confirmation,
  loaded,
  renames,
  request,
  warnings,
  notes,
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
    mutation: { candidate, renames, warnings },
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
          return yield* new LocalError(
            'cli_usage',
            'This destructive mutation requires confirmation.',
            {
              path: '--yes',
              hint: 'Review `--dry-run --output json`, then pass `--yes` (\`yes: true\` in JSON) to apply the exact cascade.',
              details: {
                operations: parseWithSchemaSync(Schema.Json, preview.diff.operations),
              },
            },
          );
        }
      }),
  });

  const mutationPayload: MutationResult = {
    committed: result.committed,
    dry_run: request.dry_run === true,
    operations: result.diff.operations,
    warnings: result.diff.warnings,
  };

  if (notes !== undefined && notes.length > 0) mutationPayload.notes = notes;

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
  } satisfies CommandResult<'mutation', MutationResult>;
});

/** Describes local native startup without reading runtime credentials or running the agent. */
const nativeStartupNotes = Effect.fn('agent.nativeStartupNotes')(function* (
  transport: Extract<AgentResource['transport'], { kind: 'native_cli' | 'mapped_cli' }>,
  projectRoot: string,
  redactedPositions: readonly number[] = [],
) {
  const cwd = transport.cwd === undefined ? undefined : resolve(projectRoot, transport.cwd);
  const { argv, missingScript } = yield* inspectNativeCommand(transport.argv, projectRoot, cwd);

  const notes =
    transport.cwd === undefined
      ? [
          'Script paths such as ./agent.mjs resolve from the project root. The agent itself starts in an empty temporary folder; add --cwd . only if it reads other files by relative path.',
        ]
      : [];

  const warnings: string[] = [];

  if (!argv[0].includes('{{') && (isAbsolute(argv[0]) || transport.env?.PATH === undefined)) {
    const found = yield* Effect.promise(() =>
      executableExists(
        argv[0].includes('/') ? resolve(cwd ?? projectRoot, argv[0]) : argv[0],
        createBaseEnvironment().PATH,
      ),
    );

    if (!found) warnings.push('The executable could not be found at its path or on PATH.');
  }

  if (missingScript !== undefined) {
    const redacted = redactedPositions.includes(1);
    const script = redacted ? REDACTED : transport.argv[1];
    const directory = redacted ? (cwd ?? projectRoot) : dirname(missingScript);

    warnings.push(
      `The script ${JSON.stringify(script)} could not be found from ${JSON.stringify(directory)}.`,
    );
  }

  return { notes, warnings };
});

/** Adds a validated agent to the candidate shared by add and import commands. */
const saveAgentResource = Effect.fn('saveAgentResource')(function* (
  options: AgentMutationCommandOptions<AgentRequest<'agent.add' | 'agent.import'>>,
  agent: AgentResource,
  definitionPreview: JsonValue | undefined,
  importWarnings: readonly string[] = [],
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
    !transport.argv.some(mapsCliInput) &&
    !mapsCliInput(transport.stdin)
  )
    startup.notes.push(
      'Case input goes to stdin as text for strings and as JSON for other values.',
    );

  const warnings = [...importWarnings, ...startup.warnings];
  const mappingWarning = caseInputMappingWarning(transport);

  if (mappingWarning !== undefined) warnings.push(mappingWarning);

  return yield* mutationResult({
    loaded,
    candidate: { ...candidate, agents },
    request,
    warnings,
    notes: startup.notes,
    confirmation: {
      definitionPreview,
      interactive: options.interactive,
      nextCommand: `attest agent test ${agent.id}`,
      prompt: options.prompt,
      requireExplicit: false,
    },
  });
});

export { saveAgentResource, mutationResult };
