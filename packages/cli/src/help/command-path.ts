import { didYouMean, findTypos, SUGGESTION_LIMIT } from '@attest/local';
import type { Command } from 'commander';

import { AttestCliError } from '../errors/cli-error.js';

/** Lists the command names from the root to this command, without `attest` itself. */
const getCommandPath = (command: Command): string[] =>
  command.parent === null ? [] : [...getCommandPath(command.parent), command.name()];

/** Writes a command the way a user types it, without arguments. */
const commandLine = (command: Command): string => ['attest', ...getCommandPath(command)].join(' ');

const listDescendants = (command: Command): Command[] =>
  command.commands.flatMap((child) => [child, ...listDescendants(child)]);

const findRoot = (command: Command): Command =>
  command.parent === null ? command : findRoot(command.parent);

/** Finds commands with exactly this name below a command, or anywhere when there are none. */
const findNamedCommands = (name: string, parent: Command): Command[] => {
  const nested = listDescendants(parent).filter((command) => command.name() === name);

  return nested.length > 0 || parent.parent === null
    ? nested
    : findNamedCommands(name, findRoot(parent));
};

/** Finds `list agents` or `show agent` for a guess such as `agent list` or `agent show`. */
const findReader = (verb: string, resource: string, root: Command): string[] => {
  const reader = root.commands.find((command) => command.name() === verb);

  const kind = reader?.registeredArguments[0]?.argChoices?.find((choice) =>
    [resource, `${resource}s`].includes(choice),
  );

  return reader === undefined || kind === undefined ? [] : [`${commandLine(reader)} ${kind}`];
};

/**
 * Suggests the reader that was meant, then typo fixes among the subcommands, then a command
 * elsewhere with exactly that name. `next` is the word typed after the unknown one.
 */
const closestCommands = (name: string, parent: Command, next?: string): string[] => {
  const root = findRoot(parent);

  const readers = [
    ...findReader(name, parent.name(), root),
    ...(next === undefined ? [] : findReader(next, name, root)),
  ];

  if (readers.length > 0) return readers;

  const typos = findTypos(name, parent.commands, (command) => command.name());

  return (typos.length > 0 ? typos : findNamedCommands(name, parent))
    .map(commandLine)
    .slice(0, SUGGESTION_LIMIT);
};

/** Finds the command that does `verb` for a kind of thing, as `test case list` for `list cases`. */
const commandsForResource = (verb: Command, resource: string): string[] => {
  const singular = resource.replace(/s$/u, '');

  return listDescendants(findRoot(verb))
    .filter((command) => command.name() === verb.name() && command.parent?.name() === singular)
    .map(commandLine);
};

/** Finds the command that `attest help` was asked about. */
const findCommand = (program: Command, path: readonly string[]): Command => {
  let current = program;

  for (const segment of path) {
    const child = current.commands.find(
      (candidate) => candidate.name() === segment || candidate.aliases().includes(segment),
    );

    if (child === undefined) {
      const suggestions = closestCommands(segment, current);

      throw new AttestCliError('cli_usage', `There is no command \`attest ${path.join(' ')}\`.`, {
        path: '<command>',
        hint: `${didYouMean(suggestions)}Run \`attest help\` to list every command.`,
        details: { unknown: segment, suggestions },
      });
    }

    current = child;
  }

  return current;
};

export {
  closestCommands,
  commandLine,
  commandsForResource,
  findCommand,
  getCommandPath,
  listDescendants,
};
