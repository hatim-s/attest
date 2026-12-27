import { redactTyped } from '@attest/contracts';
import { didYouMean, findTypos, shellWord, SUGGESTION_LIMIT } from '@attest/local';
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

type ReaderGuess = { verb: string; resource: string; operands: readonly string[] };

/**
 * Finds `list agents` or `show agent bot` for a guess such as `agent list` or `agent show bot`.
 * The operands after the guess follow, as many as the reader takes.
 */
const findReader = ({ operands, resource, verb }: ReaderGuess, root: Command): string[] => {
  const reader = root.commands.find((command) => command.name() === verb);

  const kind = reader?.registeredArguments[0]?.argChoices?.find((choice) =>
    [resource, `${resource}s`].includes(choice),
  );

  if (reader === undefined || kind === undefined) return [];
  const firstOption = operands.findIndex((operand) => operand.startsWith('-'));

  const kept = operands
    .slice(0, firstOption === -1 ? undefined : firstOption)
    .slice(0, reader.registeredArguments.length - 1);

  return [
    [commandLine(reader), kind, ...kept.map((operand) => shellWord(redactTyped(operand)))].join(
      ' ',
    ),
  ];
};

/**
 * Suggests the reader that was meant, then typo fixes among the subcommands, then a command
 * elsewhere with exactly that name. `rest` holds the words typed after the unknown one.
 */
const closestCommands = (name: string, parent: Command, rest: readonly string[] = []): string[] => {
  const root = findRoot(parent);
  const [next, ...operands] = rest;

  const readers = [
    ...findReader({ verb: name, resource: parent.name(), operands: rest }, root),
    ...(next === undefined ? [] : findReader({ verb: next, resource: name, operands }, root)),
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

/** Whether these words could stand after the command as its arguments, as `agents` after `list`. */
const takesOperands = (command: Command, operands: readonly string[]): boolean => {
  const declared = command.registeredArguments;

  if (operands.length > declared.length && declared.at(-1)?.variadic !== true) return false;

  return operands.every((operand, index) => {
    const choices = (declared[index] ?? declared.at(-1))?.argChoices;

    return choices === undefined || choices.includes(operand);
  });
};

/**
 * Finds the command that `attest help` was asked about. The path may come as one word, as in
 * `attest help "test add"`, and the arguments of the command may follow it.
 */
const findCommand = (program: Command, words: readonly string[]): Command => {
  const path = words.length === 1 ? words.join('').trim().split(/\s+/u) : words;
  let current = program;

  for (const [index, segment] of path.entries()) {
    const child = current.commands.find(
      (candidate) => candidate.name() === segment || candidate.aliases().includes(segment),
    );

    if (child === undefined) {
      const rest = path.slice(index + 1);

      if (current !== program && takesOperands(current, [segment, ...rest])) return current;
      const sameKind = commandsForResource(current, segment);
      const suggestions = sameKind.length > 0 ? sameKind : closestCommands(segment, current, rest);

      throw new AttestCliError(
        'cli_usage',
        `There is no command \`attest ${path.map(redactTyped).join(' ')}\`.`,
        {
          path: '<command>',
          hint: `${didYouMean(suggestions)}Run \`attest help\` to list every command.`,
          details: { unknown: redactTyped(segment), suggestions },
        },
      );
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
