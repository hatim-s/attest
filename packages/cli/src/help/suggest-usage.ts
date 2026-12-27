import type { Command, CommanderError } from 'commander';
import type { CliError } from '@attest/contracts';

import { didYouMean, findTypos, SUGGESTION_LIMIT } from '@attest/local';

import { optionFlag, optionWords } from '../errors/caller-path.js';
import { urlHint } from './command-help.js';
import { closestCommands, commandLine, commandsForResource } from './command-path.js';

/** Fewest letters that count as the start of a word. */
const PREFIX_LENGTH = 3;

/**
 * Suggests typo fixes, then options with a word that the unknown one shares or starts, then options
 * whose description names it, as `--output-file` for `report --html`.
 */
const closestOptions = (flag: string, command: Command): string[] => {
  const word = flag.replace(/^-+/u, '').toLowerCase();
  const options = command.options.filter(({ hidden, long }) => !hidden && long !== undefined);
  const typos = findTypos(word, options, (option) => option.name());
  const wanted = word.split('-').filter((part) => part.length > 0);

  const isMeant = (candidate: string): boolean =>
    wanted.some(
      (part) => candidate === part || (part.length >= PREFIX_LENGTH && candidate.startsWith(part)),
    );

  const related = options.filter((option) => optionWords(option).some(isMeant));

  const described = options.filter(({ description }) =>
    description
      .toLowerCase()
      .split(/[^a-z0-9]+/u)
      .some((candidate) => wanted.includes(candidate)),
  );

  const closest = [typos, related, described].find((found) => found.length > 0) ?? [];

  return closest.map(({ flags }) => flags);
};

type UsageExplanation = Pick<CliError, 'details' | 'message' | 'path'> & { hint: string };

/** Commander keeps the words an error is about only inside its message, between quotes. */
const quotedWords = (error: CommanderError): string[] =>
  [...error.message.matchAll(/'([^']*)'/gu)].map(([, word]) => word ?? '');

/** Names the option or argument that a usage error is about. */
const usageErrorPath = (error: CommanderError, command: Command): string | undefined => {
  const [first = '', second = ''] = quotedWords(error);
  const option = command.options.find(({ flags }) => flags === first);

  if (option !== undefined) return optionFlag(option);

  switch (error.code) {
    case 'commander.unknownOption':
      return first;
    case 'commander.unknownCommand':
      return '<command>';
    case 'commander.missingArgument':
      return `<${first}>`;
    case 'commander.invalidArgument':
      return `<${second}>`;
    default:
      return undefined;
  }
};

/** Finds the wrong word of a usage error and the registered names close to it. */
const findSuggestions = (
  error: CommanderError,
  command: Command,
): { unknown: string; suggestions: string[]; listed: string } | undefined => {
  const quoted = quotedWords(error);

  switch (error.code) {
    case 'commander.unknownOption': {
      const unknown = quoted[0] ?? '';

      return { unknown, suggestions: closestOptions(unknown, command), listed: 'all options' };
    }

    case 'commander.unknownCommand': {
      const unknown = quoted[0] ?? '';

      return {
        unknown,
        suggestions: closestCommands(unknown, command, command.args.slice(1)),
        listed: 'all commands',
      };
    }

    case 'commander.invalidArgument': {
      const option = command.options.find(({ flags }) => flags === quoted[0]);
      const argument = command.registeredArguments.find((each) => each.name() === quoted[1]);
      const unknown = (option === undefined ? quoted[0] : quoted[1]) ?? '';
      const choices = option?.argChoices ?? argument?.argChoices ?? [];

      const typos = findTypos(unknown, choices, (choice) => choice);

      // `--output report.html` meant the option that takes a file.
      const fileOption = command.options.find(
        ({ long }) => long !== undefined && long === `${option?.long}-file`,
      );

      if (/[./\\]/u.test(unknown) && fileOption !== undefined)
        return { unknown, suggestions: [fileOption.flags], listed: 'all options' };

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
  const path = usageErrorPath(error, command);
  const found = findSuggestions(error, command);

  const isAboutUrl =
    error.code === 'commander.excessArguments'
      ? command.args.some((argument) => /^https?:/iu.test(argument))
      : found?.unknown.toLowerCase().split('-').includes('url') === true;

  const redirect = isAboutUrl ? urlHint(command) : undefined;

  if (error.code === 'commander.excessArguments') {
    return {
      message,
      hint: `${redirect ?? 'Put quotes around a value that has spaces, and pass settings as options.'}\n${pointToHelp(command, 'all options')}`,
    };
  }

  if (found === undefined) {
    return { message, path, hint: pointToHelp(command, 'all options') };
  }

  const { listed, unknown } = found;
  const suggestions = found.suggestions.slice(0, SUGGESTION_LIMIT);
  const closest = didYouMean(suggestions).trimEnd();

  return {
    message,
    path,
    hint: [closest, redirect, pointToHelp(command, listed)]
      .filter((line) => line !== undefined && line !== '')
      .join('\n'),
    details: { unknown, suggestions },
  };
};

export { explainUsageError };
