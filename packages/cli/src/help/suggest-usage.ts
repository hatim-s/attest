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

/** Lists names as `a`, `b` or `c`. */
const joinNames = (names: readonly string[]): string => {
  const quoted = names.map((name) => `\`${name}\``);

  return quoted.length < 2
    ? quoted.join('')
    : `${quoted.slice(0, -1).join(', ')} or ${quoted.at(-1)}`;
};

type UsageExplanation = Pick<CliError, 'details' | 'message'> & { hint: string };

/** Finds the wrong word of a usage error and the registered names close to it. */
const findSuggestions = (
  error: CommanderError,
  command: Command,
): { unknown: string; suggestions: string[]; listed: string } | undefined => {
  // Commander keeps the wrong word only inside the message, between quotes.
  const quoted = [...error.message.matchAll(/'([^']*)'/gu)].map(([, word]) => word ?? '');

  switch (error.code) {
    case 'commander.unknownOption': {
      const unknown = quoted[0] ?? '';

      return { unknown, suggestions: closestOptions(unknown, command), listed: 'every option' };
    }

    case 'commander.unknownCommand': {
      const unknown = quoted[0] ?? '';

      return { unknown, suggestions: closestCommands(unknown, command), listed: 'every command' };
    }

    case 'commander.invalidArgument': {
      const option = command.options.find(({ flags }) => flags === quoted[0]);
      const argument = command.registeredArguments.find((each) => each.name() === quoted[1]);
      const unknown = (option === undefined ? quoted[0] : quoted[1]) ?? '';
      const choices = option?.argChoices ?? argument?.argChoices ?? [];

      return {
        unknown,
        suggestions: findTypos(unknown, choices, (choice) => choice),
        listed: 'the accepted values',
      };
    }

    default:
      return undefined;
  }
};

/**
 * Turns a Commander usage error into one message and one hint: the closest names when a word was
 * wrong, and the help command that lists the rest.
 */
const explainUsageError = (error: CommanderError, command: Command): UsageExplanation => {
  const line = commandLine(command);

  // Commander asks for its help, instead of failing, when a group is called without a subcommand.
  if (error.code === 'commander.help') {
    const subcommands = command.commands.map((child) => child.name());

    return {
      message: `\`${line}\` needs a subcommand: ${subcommands.join(', ')}.`,
      hint: `Run \`${line} --help\` to see what each one does.`,
      details: { subcommands },
    };
  }

  const message = error.message.replace(/^error: /u, '');
  const found = findSuggestions(error, command);

  if (found === undefined) {
    return { message, hint: `Run \`${line} --help\` to see its arguments and options.` };
  }

  const { listed, unknown } = found;
  const suggestions = found.suggestions.slice(0, SUGGESTION_LIMIT);
  const closest = suggestions.length === 0 ? '' : `Did you mean ${joinNames(suggestions)}? `;

  return {
    message,
    hint: `${closest}Run \`${line} --help\` to list ${listed}.`,
    details: { unknown, suggestions },
  };
};

export { explainUsageError };
