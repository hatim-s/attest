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

/** Suggests typo fixes among the subcommands, or a deeper command with exactly that name. */
const closestCommands = (name: string, parent: Command): string[] => {
  const typos = findTypos(name, parent.commands, (command) => command.name());
  const nested = listDescendants(parent).filter((command) => command.name() === name);

  return (typos.length > 0 ? typos : nested).map(commandLine).slice(0, SUGGESTION_LIMIT);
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
        path: segment,
        hint: `${didYouMean(suggestions)}Run \`attest help\` to list every command.`,
        details: { unknown: segment, suggestions },
      });
    }

    current = child;
  }

  return current;
};

export { closestCommands, commandLine, findCommand, getCommandPath, listDescendants };
