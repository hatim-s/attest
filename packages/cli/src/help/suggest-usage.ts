import type { Command, CommanderError } from 'commander';
import { redactTyped, type CliError } from '@tasdiq/contracts';
import { didYouMean, findTypos, SUGGESTION_LIMIT } from '@tasdiq/local';

import { optionFlag, optionWords, typedOptionName } from '../errors/caller-path.js';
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

/**
 * Names the arguments a command takes and how many words are left over. The words themselves stay
 * out, because an extra one is often a URL or a key that belongs in an option.
 */
const describeExtraArguments = (command: Command): string => {
  const taken = command.registeredArguments;
  const extra = command.args.length - taken.length;
  const names = taken.map((argument) => `<${argument.name()}>`).join(' ');
  const count = taken.length === 1 ? '1 argument' : `${String(taken.length)} arguments`;

  return `\`${commandLine(command)}\` takes ${taken.length === 0 ? 'no arguments' : `${count}, ${names}`}. There ${extra === 1 ? 'is 1 extra argument' : `are ${String(extra)} extra arguments`}.`;
};

/** The part of a Commander message that holds what was typed, by error code. */
const TYPED_WORD = {
  'commander.unknownOption': /(?<=unknown option ').*(?=')/su,
  'commander.unknownCommand': /(?<=unknown command ').*(?=')/su,
  'commander.invalidArgument': /(?<=(?:argument|value) ').*(?=' is invalid)/su,
} as const;

type WrongWord = {
  /** The word as it was typed. Only compare it, because it can hold a credential. */
  typed: string;
  /** The word as the error may print it. */
  shown: string;
  /** The Commander message with `shown` in the place of the typed word. */
  message: string;
};

/** Reads the wrong word out of a Commander message, which is the only place that has it. */
const readWrongWord = (error: CommanderError, message: string): WrongWord | undefined => {
  const pattern = Object.entries(TYPED_WORD).find(([code]) => code === error.code)?.[1];
  const typed = pattern?.exec(message)?.[0];

  if (pattern === undefined || typed === undefined) return undefined;

  const shown =
    error.code === 'commander.unknownOption' ? typedOptionName(typed) : redactTyped(typed);

  return { typed, shown, message: message.replace(pattern, () => shown) };
};

/** Lists the names that a Commander message puts between quotes. */
const quotedNames = (message: string): string[] =>
  [...message.matchAll(/'([^']*)'/gu)].map(([, name]) => name ?? '');

/** Names the option or argument that a usage error is about. */
const usageErrorPath = (
  { code }: CommanderError,
  message: string,
  command: Command,
): string | undefined => {
  const [first = '', second = ''] = quotedNames(message);
  const option = command.options.find(({ flags }) => flags === first);

  if (option !== undefined) return optionFlag(option);

  switch (code) {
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

type Suggestions = { suggestions: string[]; listed: string };

/** Finds the registered names close to the wrong word, and what the help command lists. */
const findSuggestions = (
  { code }: CommanderError,
  { message, shown, typed }: WrongWord,
  command: Command,
): Suggestions => {
  switch (code) {
    case 'commander.unknownOption':
      return { suggestions: closestOptions(shown, command), listed: 'all options' };

    case 'commander.unknownCommand':
      return {
        suggestions: closestCommands(typed, command, command.args.slice(1)),
        listed: 'all commands',
      };

    default: {
      const quoted = quotedNames(message);
      const option = command.options.find(({ flags }) => flags === quoted[0]);
      const argument = command.registeredArguments.find((each) => each.name() === quoted[1]);
      const choices = option?.argChoices ?? argument?.argChoices ?? [];
      const typos = findTypos(typed, choices, (choice) => choice);

      // `--output report.html` meant the option that takes a file.
      const fileOption = command.options.find(
        ({ long }) => long !== undefined && long === `${option?.long}-file`,
      );

      if (/[./\\]/u.test(typed) && fileOption !== undefined)
        return { suggestions: [fileOption.flags], listed: 'all options' };

      return {
        suggestions: typos.length > 0 ? typos : commandsForResource(command, typed),
        listed: 'the accepted values',
      };
    }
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

  if (error.code === 'commander.excessArguments') {
    const redirect = command.args.some((argument) => /^https?:/iu.test(argument))
      ? urlHint(command)
      : undefined;

    return {
      message: describeExtraArguments(command),
      hint: `${redirect ?? 'Put quotes around a value that has spaces, and pass settings as options.'}\n${pointToHelp(command, 'all options')}`,
    };
  }

  const original = error.message.replace(/^error: /u, '');
  const wrong = readWrongWord(error, original);

  if (wrong === undefined) {
    return {
      message: original,
      path: usageErrorPath(error, original, command),
      hint: pointToHelp(command, 'all options'),
    };
  }

  const { message, shown } = wrong;
  const { listed, suggestions: found } = findSuggestions(error, wrong, command);
  const suggestions = found.slice(0, SUGGESTION_LIMIT);
  const redirect = shown.toLowerCase().split('-').includes('url') ? urlHint(command) : undefined;

  return {
    message,
    path: usageErrorPath(error, message, command),
    hint: [didYouMean(suggestions).trimEnd(), redirect, pointToHelp(command, listed)]
      .filter((line) => line !== undefined && line !== '')
      .join('\n'),
    details: { unknown: shown, suggestions },
  };
};

export { explainUsageError };
