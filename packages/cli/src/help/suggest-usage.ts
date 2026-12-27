import type { Command, CommanderError, Option } from 'commander';
import type { CliError } from '@attest/contracts';

import { getCommandPath } from './command-help.js';

const SUGGESTION_LIMIT = 3;

/** Counts the single-character edits, swaps included, that turn one word into the other. */
const editDistance = (left: string, right: string): number => {
  const rows = Array.from({ length: left.length + 1 }, (_, row) =>
    Array.from({ length: right.length + 1 }, (_, column) => (row === 0 ? column : row)),
  );

  const at = (row: number, column: number): number => rows[row]?.[column] ?? Infinity;

  for (let row = 1; row <= left.length; row += 1) {
    for (let column = 1; column <= right.length; column += 1) {
      const same = left[row - 1] === right[column - 1];
      const swapped = left[row - 1] === right[column - 2] && left[row - 2] === right[column - 1];

      rows[row]![column] = Math.min(
        at(row - 1, column) + 1,
        at(row, column - 1) + 1,
        at(row - 1, column - 1) + (same ? 0 : 1),
        swapped ? at(row - 2, column - 2) + 1 : Infinity,
      );
    }
  }

  return at(left.length, right.length);
};

/** Keeps the candidates close enough to be a typo of `word`, closest first. */
const findTypos = <Candidate>(
  word: string,
  candidates: readonly Candidate[],
  nameOf: (candidate: Candidate) => string,
): Candidate[] => {
  // One edit in three characters still reads as the same word.
  const allowed = Math.max(1, Math.floor(word.length / 3));

  return candidates
    .flatMap((candidate) => {
      const distance = editDistance(word, nameOf(candidate));

      return distance <= allowed ? [{ candidate, distance }] : [];
    })
    .sort((left, right) => left.distance - right.distance)
    .map(({ candidate }) => candidate);
};

/** The words an option answers to: its name's parts and its value, as `url` in `--http <url>`. */
const optionWords = (option: Option): string[] =>
  option.flags
    .split(/[^A-Za-z0-9]+/u)
    .filter((word) => word.length > 1)
    .map((word) => word.toLowerCase());

/** Suggests typo fixes, or options that share a whole word with the unknown one. */
const closestOptions = (flag: string, command: Command): string[] => {
  const word = flag.replace(/^-+/u, '').toLowerCase();
  const options = command.options.filter(({ hidden, long }) => !hidden && long !== undefined);
  const typos = findTypos(word, options, (option) => option.name());
  const wanted = word.split('-');

  const related = options.filter((option) =>
    optionWords(option).some((candidate) => wanted.includes(candidate)),
  );

  return (typos.length > 0 ? typos : related).map(({ flags }) => flags);
};

const listDescendants = (command: Command): Command[] =>
  command.commands.flatMap((child) => [child, ...listDescendants(child)]);

const commandLine = (command: Command): string => ['attest', ...getCommandPath(command)].join(' ');

/** Suggests typo fixes among the subcommands, or a deeper command with exactly that name. */
const closestCommands = (name: string, parent: Command): string[] => {
  const typos = findTypos(name, parent.commands, (command) => command.name());

  const nested = listDescendants(parent).filter((command) => command.name() === name);

  return (typos.length > 0 ? typos : nested).map(commandLine);
};

/**
 * Explains an unknown option or command: the closest names, and the help command that lists them
 * all. Returns undefined for any other Commander error.
 */
const suggestUsage = (
  error: CommanderError,
  command: Command,
): (Pick<CliError, 'details'> & { hint: string }) | undefined => {
  const isOption = error.code === 'commander.unknownOption';

  if (!isOption && error.code !== 'commander.unknownCommand') return undefined;

  // Commander keeps the unknown name only inside the message, between quotes.
  const unknown = /'(.*)'/u.exec(error.message)?.[1] ?? '';

  const suggestions = (
    isOption ? closestOptions(unknown, command) : closestCommands(unknown, command)
  ).slice(0, SUGGESTION_LIMIT);

  const help = ['attest help', ...getCommandPath(command), '--output json'].join(' ');

  const names = suggestions.map((name) => `\`${name}\``);

  const closest =
    names.length === 0
      ? ''
      : `Did you mean ${[names.slice(0, -1).join(', '), ...names.slice(-1)].filter((part) => part !== '').join(' or ')}? `;

  return {
    hint: `${closest}Run \`${help}\` to list every ${isOption ? 'option' : 'command'}.`,
    details: { unknown, suggestions },
  };
};

export { suggestUsage };
