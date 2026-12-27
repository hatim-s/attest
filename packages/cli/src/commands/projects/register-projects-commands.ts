import * as Effect from 'effect/Effect';
import type { RegistryEntry } from '@attest/local/registry';
import { setCliCommandHelpMetadata } from '../../help/command-help.js';
import { commonOption, outputFormat, outputOption } from '../shared/cli-options.js';
import type { CommonCliOptions } from '../shared/cli-options.js';
import type { CommandContext } from '../shared/command-context.js';
import { renderResult } from '../shared/command-result.js';
import { localRegistry } from '../shared/local-modules.js';

type ProjectsAddOptions = CommonCliOptions & {
  name?: string;
};

/** The registry file keeps its own field names; results use the names every command shares. */
const toRegisteredProject = ({ key, name, root, projectId, registeredAt }: RegistryEntry) => ({
  key,
  name,
  root,
  project_id: projectId,
  registered_at: registeredAt,
});

type RegisteredProject = ReturnType<typeof toRegisteredProject>;

/** One line per project: key, name and root, in registration order. */
const renderProjectList = ({ items }: { items: readonly RegisteredProject[] }): string =>
  items.length === 0
    ? 'No registered projects. Run `attest projects add <dir>` to register one.'
    : items.map(({ key, name, root }) => `  ${key}  ${name}  ${root}`).join('\n');

/** Registers `attest projects list|add|remove` over the global project registry. */
const registerProjectsCommands = ({
  io,
  program,
  registryPath,
  submit,
  workingDirectory,
}: CommandContext): void => {
  const projects = program
    .command('projects')
    .description('List, register and remove projects in the global registry.');

  const list = projects
    .command('list')
    .description('List registered projects.')
    .addOption(commonOption(outputOption()))
    .action((options: CommonCliOptions) =>
      submit(
        Effect.gen(function* () {
          const { readRegistry } = yield* localRegistry;
          const { projects: entries } = yield* readRegistry(registryPath);

          io.output(
            renderResult(
              'projects.list',
              outputFormat(options),
              { items: entries.map(toRegisteredProject) },
              renderProjectList,
            ),
          );
        }),
      ),
    );

  const add = projects
    .command('add')
    .description('Register a project directory so `attest web --all` serves it.')
    .argument('[directory]', 'project directory', '.')
    .option('--name <name>', 'display name; defaults to the manifest name or directory name')
    .addOption(commonOption(outputOption()))
    .action((directory: string, options: ProjectsAddOptions) =>
      submit(
        Effect.gen(function* () {
          const { addProject } = yield* localRegistry;

          const entry = yield* addProject({
            registryPath,
            directory,
            name: options.name,
            workingDirectory,
          });

          io.output(
            renderResult(
              'projects.add',
              outputFormat(options),
              toRegisteredProject(entry),
              ({ key, name, root }) => `Registered ${name} as ${key} (${root}).`,
            ),
          );
        }),
      ),
    );

  const remove = projects
    .command('remove')
    .description('Remove a project from the registry; its files stay untouched.')
    .argument('<key-or-dir>', 'registered key or project directory')
    .addOption(commonOption(outputOption()))
    .action((keyOrRoot: string, options: CommonCliOptions) =>
      submit(
        Effect.gen(function* () {
          const { unregisterProject } = yield* localRegistry;
          const entry = yield* unregisterProject({ registryPath, keyOrRoot, workingDirectory });

          io.output(
            renderResult(
              'projects.remove',
              outputFormat(options),
              toRegisteredProject(entry),
              ({ key, root }) => `Removed ${key} (${root}).`,
            ),
          );
        }),
      ),
    );

  setCliCommandHelpMetadata(list, { examples: ['attest projects list --output json'] });
  setCliCommandHelpMetadata(add, {
    examples: ['attest projects add', 'attest projects add ../support --name Support'],
  });
  setCliCommandHelpMetadata(remove, { examples: ['attest projects remove support'] });
  setCliCommandHelpMetadata(projects, {
    examples: ['attest projects add .', 'attest projects list --output json', 'attest web --all'],
  });
};

export { registerProjectsCommands };
