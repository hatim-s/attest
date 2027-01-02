import * as Effect from 'effect/Effect';
import type { ProjectInitCommandOptions, ListResourceType } from '@tasdiq/local/project';
import { Argument, type Command } from 'commander';

import { setMutationHelp, setCliCommandHelpMetadata } from '../help/command-help.js';
import {
  renderSchemaList,
  renderSchemaPrint,
  runSchemaListCommand,
  runSchemaPrintCommand,
} from './schema/schema-command.js';
import {
  addCommonOptions,
  addMutationOptions,
  commonOption,
  mutationRequestFields,
  outputFormat,
  outputOption,
  promptContext,
  type CommonCliOptions,
  type MutationCliOptions,
} from './shared/cli-options.js';
import { registerProjectRegistryCommands } from './project/register-project-registry-commands.js';
import { assertNoRequestOverlap, registerMutationAction } from './shared/command-request.js';
import type { CommandContext } from './shared/command-context.js';
import { renderCommandResult, renderResult } from './shared/command-result.js';
import { localProject } from './shared/local-modules.js';
import { localPrompt } from './shared/required-input.js';

type ProjectInitCliOptions = MutationCliOptions & Pick<ProjectInitCommandOptions, 'name'>;

const registerProjectInit = (
  command: Command,
  aliasFor: string | undefined,
  context: CommandContext,
): void => {
  addMutationOptions(command)
    .argument('[directory]', 'target project directory')
    .option('--name <name>', 'project display name; defaults to the directory name')
    .action((directory: string | undefined, options: ProjectInitCliOptions) =>
      context.submit(
        Effect.gen(function* () {
          const prompt = promptContext(options, context.interaction, context.signal);
          const { runProjectInitCommand } = yield* localProject;

          if (options.fromJson !== undefined) yield* assertNoRequestOverlap(command);

          const result = yield* runProjectInitCommand({
            directory,
            dryRun: options.dryRun,
            expectedProjectHash: options.ifProjectHash,
            fromJson: options.fromJson,
            interactive: prompt.interactive,
            name: options.name,
            prompt: localPrompt(prompt),
            projectDirectory: options.project,
            readStdin: context.interaction.readStdin,
            registryPath: context.registryPath,
            workingDirectory: context.workingDirectory,
            yes: options.yes,
          });

          context.io.output(renderCommandResult('project.init', outputFormat(options), result));
        }),
      ),
    );
  setCliCommandHelpMetadata(command, {
    aliasFor,
    examples: [
      'tasdiq project init --name support',
      'tasdiq project init --from-json ./request.json --output json',
      'tasdiq project init --dry-run --non-interactive --output json',
    ],
    readsRequest: true,
    options: { project: { conflicts: ['directory'] } },
  });
};

/** Registers the `project` group and its shortcut `init`. */
const registerProjectCommands = (context: CommandContext): void => {
  const project = context.program
    .command('project')
    .description('Initialize, inspect and register projects.');

  registerProjectInit(
    project.command('init').description('Initialize one canonical Tasdiq project.'),
    undefined,
    context,
  );
  // Commander aliases only name siblings, so the top-level `init` is its own registration.
  registerProjectInit(
    context.program.command('init').description('Alias for `tasdiq project init`.'),
    'project.init',
    context,
  );

  const sync = addMutationOptions(
    project.command('sync').description('Accept authored resource edits into the manifest.'),
  );

  registerMutationAction(sync, context, {
    command: 'project.sync',
    build: function* (_, options) {
      return mutationRequestFields('project.sync', options);
    },
    execute: function* ({ request, options, prompt }) {
      const { runProjectSyncCommand } = yield* localProject;

      const result = yield* runProjectSyncCommand({
        request,
        project: options.project,
        // Without a question to ask, an unconfirmed sync fails and names --yes.
        prompt: prompt.interactive ? localPrompt(prompt) : undefined,
        workingDirectory: context.workingDirectory,
      });

      context.io.output(renderCommandResult('project.sync', outputFormat(options), result));
    },
  });
  setMutationHelp(sync, {
    examples: ['tasdiq project sync --dry-run', 'tasdiq project sync --yes'],
  });

  const inspections = [
    {
      name: 'show',
      description: 'Show the discovered project manifest.',
      operation: 'runProjectShowCommand',
    },
    {
      name: 'validate',
      description: 'Validate every authored project resource.',
      operation: 'runProjectValidateCommand',
    },
  ] as const;

  for (const { description, name, operation } of inspections) {
    const inspection = addCommonOptions(project.command(name).description(description)).action(
      (options: CommonCliOptions) =>
        context.submit(
          Effect.gen(function* () {
            const run = (yield* localProject)[operation];

            const result = yield* run({
              project: options.project,
              workingDirectory: context.workingDirectory,
            });

            context.io.output(
              renderCommandResult(`project.${name}`, outputFormat(options), result),
            );
          }),
        ),
    );

    setCliCommandHelpMetadata(inspection, {
      examples: [
        `tasdiq project ${name}`,
        `tasdiq --project ./evals project ${name} --output json`,
      ],
    });
  }

  registerProjectRegistryCommands(project, context);
  setCliCommandHelpMetadata(project, {
    examples: ['tasdiq project init', 'tasdiq project show --output json', 'tasdiq project list'],
  });
};

/** Registers `list`, which names the resources or runs of a project. */
const registerListCommand = (context: CommandContext): void => {
  const list = addCommonOptions(
    context.program
      .command('list')
      .description('List the agents, tests, datasets, metrics or runs of a project.'),
  )
    .addArgument(
      new Argument('<resource>', 'resource collection').choices([
        'agents',
        'tests',
        'datasets',
        'metrics',
        'runs',
      ]),
    )
    .action((resourceType: ListResourceType, options: CommonCliOptions) =>
      context.submit(
        Effect.gen(function* () {
          const { runListCommand } = yield* localProject;

          const result = yield* runListCommand({
            onRepair: context.io.error,
            project: options.project,
            resourceType,
            workingDirectory: context.workingDirectory,
          });

          context.io.output(renderCommandResult('list', outputFormat(options), result));
        }),
      ),
    );

  setCliCommandHelpMetadata(list, {
    examples: ['tasdiq list tests', 'tasdiq list runs --output json'],
  });
};

/** Registers the `schema` group, which prints the JSON Schemas of the contracts. */
const registerSchemaCommands = (context: CommandContext): void => {
  const schema = context.program
    .command('schema')
    .description('List or print generated contract JSON Schemas.');

  const schemaList = schema
    .command('list')
    .description('List registered contract schema ids.')
    .addOption(commonOption(outputOption()))
    .action((options: CommonCliOptions) => {
      context.io.output(
        renderResult(
          'schema.list',
          outputFormat(options),
          runSchemaListCommand(),
          renderSchemaList,
        ),
      );
    });

  setCliCommandHelpMetadata(schemaList, { examples: ['tasdiq schema list --output json'] });

  const schemaPrint = schema
    .command('print')
    .description('Print one registered contract JSON Schema.')
    .argument('<schema-id>', 'schema id such as tasdiq.agent, or its short name agent')
    .addOption(commonOption(outputOption()))
    .action((schemaId: string, options: CommonCliOptions) => {
      context.io.output(
        renderResult(
          'schema.print',
          outputFormat(options),
          runSchemaPrintCommand(schemaId),
          renderSchemaPrint,
        ),
      );
    });

  setCliCommandHelpMetadata(schemaPrint, {
    examples: ['tasdiq schema print tasdiq.agent', 'tasdiq schema print tasdiq.case --output json'],
  });
  setCliCommandHelpMetadata(schema, {
    examples: ['tasdiq schema list', 'tasdiq schema print tasdiq.agent --output json'],
  });
};

export { registerListCommand, registerProjectCommands, registerSchemaCommands };
