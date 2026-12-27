import * as Effect from 'effect/Effect';
import type { Command } from 'commander';
import type { RegistryEntry } from '@attest/local/registry';
import { setCliCommandHelpMetadata } from '../../help/command-help.js';
import { commonOption, outputFormat, outputOption } from '../shared/cli-options.js';
import type { CommonCliOptions } from '../shared/cli-options.js';
import type { CommandContext } from '../shared/command-context.js';
import { renderResult } from '../shared/command-result.js';
import { localRegistry } from '../shared/local-modules.js';
import { toTerminalLine } from '../shared/terminal-text.js';

type ProjectRegisterOptions = CommonCliOptions & {
  name?: string;
};

/** The registry file keeps its own field names; results use the names every command shares. The id
 * is unique in the registry, while two copies of one project share their `project_id`. */
const toRegisteredProject = ({ key, name, root, projectId, registeredAt }: RegistryEntry) => ({
  id: key,
  name,
  root,
  project_id: projectId,
  registered_at: registeredAt,
});

type RegisteredProject = ReturnType<typeof toRegisteredProject>;

/** One line per project: id, name and root, in registration order. */
const renderProjectList = ({ items }: { items: readonly RegisteredProject[] }): string =>
  items.length === 0
    ? 'No registered projects. Run `attest project register <dir>` to register one.'
    : items
        .map(({ id, name, root }) => `  ${id}  ${toTerminalLine(name)}  ${toTerminalLine(root)}`)
        .join('\n');

/** Adds `list`, `register` and `unregister` to `attest project`, over the global registry. */
const registerProjectRegistryCommands = (
  project: Command,
  { io, registryPath, submit, workingDirectory }: CommandContext,
): void => {
  const list = project
    .command('list')
    .description('List the projects in the global registry.')
    .addOption(commonOption(outputOption()))
    .action((options: CommonCliOptions) =>
      submit(
        Effect.gen(function* () {
          const { readRegistry } = yield* localRegistry;
          const { projects: entries } = yield* readRegistry(registryPath);

          io.output(
            renderResult(
              'project.list',
              outputFormat(options),
              { resource_type: 'project' as const, items: entries.map(toRegisteredProject) },
              renderProjectList,
            ),
          );
        }),
      ),
    );

  const register = project
    .command('register')
    .description('Register a project directory so `attest web --all` serves it.')
    .argument('[directory]', 'project directory', '.')
    .option('--name <name>', 'display name; defaults to the manifest name or directory name')
    .addOption(commonOption(outputOption()))
    .action((directory: string, options: ProjectRegisterOptions) =>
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
              'project.register',
              outputFormat(options),
              toRegisteredProject(entry),
              ({ id, name, root }) =>
                `Registered ${toTerminalLine(name)} as ${id} (${toTerminalLine(root)}).`,
            ),
          );
        }),
      ),
    );

  const unregister = project
    .command('unregister')
    .description('Remove a project from the registry; its files stay untouched.')
    .argument('<id>', 'id from `attest project list`, or the project directory')
    .addOption(commonOption(outputOption()))
    .action((id: string, options: CommonCliOptions) =>
      submit(
        Effect.gen(function* () {
          const { unregisterProject } = yield* localRegistry;
          const entry = yield* unregisterProject({ registryPath, id, workingDirectory });

          io.output(
            renderResult(
              'project.unregister',
              outputFormat(options),
              toRegisteredProject(entry),
              ({ id: removed, root }) => `Unregistered ${removed} (${toTerminalLine(root)}).`,
            ),
          );
        }),
      ),
    );

  setCliCommandHelpMetadata(list, { examples: ['attest project list --output json'] });
  setCliCommandHelpMetadata(register, {
    examples: ['attest project register', 'attest project register ../support --name Support'],
  });
  setCliCommandHelpMetadata(unregister, { examples: ['attest project unregister support'] });
};

export { registerProjectRegistryCommands };
