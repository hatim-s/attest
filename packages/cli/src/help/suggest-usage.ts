import type { Command, CommanderError, Option } from 'commander';
import type { CliError } from '@attest/contracts';

import { didYouMean, findTypos, SUGGESTION_LIMIT } from '@attest/local';

import { closestCommands, commandLine, commandsForResource } from './command-path.js';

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

      return { unknown, suggestions: closestOptions(unknown, command), listed: 'all options' };
    }

    case 'commander.unknownCommand': {
      const unknown = quoted[0] ?? '';

      return { unknown, suggestions: closestCommands(unknown, command), listed: 'all commands' };
    }

    case 'commander.invalidArgument': {
      const option = command.options.find(({ flags }) => flags === quoted[0]);
      const argument = command.registeredArguments.find((each) => each.name() === quoted[1]);
      const unknown = (option === undefined ? quoted[0] : quoted[1]) ?? '';
      const choices = option?.argChoices ?? argument?.argChoices ?? [];

      const typos = findTypos(unknown, choices, (choice) => choice);

      return {
        unknown,
        suggestions: typos.length > 0 ? typos : commandsForResource(command, unknown),
        listed: 'the accepted values',
      };
    }

    default:
      return undefined;
  }
};

/** Ends a usage hint with one line on how to call the command and one on where the rest is. */
const pointToHelp = (command: Command, listed: string): string => {
  const usage =
    command.commands.length > 0 ? '' : `Usage: ${command.createHelp().commandUsage(command)}\n`;

  return `${usage}Run \`${commandLine(command)} --help\` for ${listed}.`;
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

  if (error.code === 'commander.excessArguments') {
    return {
      message,
      hint: `Put quotes around a value that has spaces, and pass settings as options.\n${pointToHelp(command, 'all options')}`,
    };
  }

  if (found === undefined) {
    return { message, hint: pointToHelp(command, 'all options') };
  }

  const { listed, unknown } = found;
  const suggestions = found.suggestions.slice(0, SUGGESTION_LIMIT);
  const closest = didYouMean(suggestions).trimEnd();

  return {
    message,
    hint: [...(closest === '' ? [] : [closest]), pointToHelp(command, listed)].join('\n'),
    details: { unknown, suggestions },
  };
};

export { explainUsageError };
