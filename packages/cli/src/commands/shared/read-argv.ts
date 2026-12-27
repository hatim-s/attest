import { redactTyped, type EvalOutputMode } from '@tasdiq/contracts';
import type { Command, Option } from 'commander';

import { optionFlag, typedOptionName } from '../../errors/caller-path.js';
import { TasdiqCliError } from '../../errors/cli-error.js';

type MissingValue = { option: Option; followedBy: string };

/** What the command line says before Commander validates it. */
type ArgvReading = {
  /** The deepest registered command the line names. */
  leaf: Command;
  /**
   * The machine output mode asked for, wherever `--output` stands. It is kept when another
   * `--output` disagrees, because the caller that wrote `json` can read nothing else. `json` wins
   * over `jsonl`: a line that asks for both is refused, and one document says so.
   */
  output: Exclude<EvalOutputMode, 'human'> | undefined;
  /** Every `--output` value in order. */
  outputs: readonly string[];
  /** The first option followed by another flag instead of its value. */
  missingValue: MissingValue | undefined;
};

const flagOf = (token: string): string => token.split('=', 1)[0] ?? token;

const findOption = (commands: readonly Command[], token: string): Option | undefined =>
  commands
    .flatMap(({ options }) => options)
    .find(({ long, short }) => long === flagOf(token) || short === token);

/** Anything with two dashes is a flag here, so a typo of one is not taken as a value either. */
const looksLikeFlag = (commands: readonly Command[], token: string): boolean =>
  token.startsWith('--') || findOption(commands, token) !== undefined;

/** Machine output modes, the one that wins first. */
const MACHINE_OUTPUTS = ['json', 'jsonl'] as const;

/**
 * Walks the command line with the registered grammar and runs nothing. Commander takes the token
 * after a value option as its value even when that token is a flag, so `--case --output json`
 * would run in human mode with a case named `--output`. Here a flag is never a value, registered
 * or not; `--case=--output` still passes one on purpose.
 */
const readArgv = (program: Command, argv: readonly string[]): ArgvReading => {
  let leaf = program;
  const outputs: string[] = [];
  let missingValue: MissingValue | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] ?? '';

    if (token === '--') break;

    if (token.startsWith('--output=')) {
      outputs.push(token.slice('--output='.length));
      continue;
    }

    if (!token.startsWith('-')) {
      leaf =
        leaf.commands.find(
          (command) => command.name() === token || command.aliases().includes(token),
        ) ?? leaf;
      continue;
    }

    const known = leaf === program ? [program] : [leaf, program];
    const option = findOption(known, token);

    if (option === undefined || !option.required || token.includes('=')) continue;
    const value = argv[index + 1];

    // Commander reports a value missing at the end of the line itself.
    if (value === undefined) break;

    if (looksLikeFlag(known, value)) {
      missingValue ??= { option, followedBy: value };
      continue;
    }

    if (option.long === '--output') outputs.push(value);
    index += 1;
  }

  const output = MACHINE_OUTPUTS.find((format) => outputs.includes(format));

  return { leaf, output, outputs, missingValue };
};

/** Rejects a line that asks for two formats, or where a flag stands in the place of a value. */
const assertOptionValues = ({ missingValue, outputs }: ArgvReading): void => {
  const formats = [...new Set(outputs)];

  if (formats.length > 1) {
    throw new TasdiqCliError(
      'cli_usage',
      `\`--output\` was given as ${formats.map(redactTyped).join(' and ')}.`,
      {
        path: '--output',
        hint: 'Pass --output once.',
      },
    );
  }

  if (missingValue === undefined) return;
  const { followedBy, option } = missingValue;
  const flag = optionFlag(option);
  const follower = typedOptionName(followedBy);
  const attached = follower === followedBy ? followedBy : '<value>';

  throw new TasdiqCliError(
    'cli_usage',
    `Option \`${option.flags}\` needs a value, but \`${follower}\` follows it.`,
    {
      path: flag,
      hint: `Write the value after ${flag}. If ${attached === followedBy ? `the value is \`${follower}\` itself` : 'that is the value'}, write \`${flag}=${attached}\`.`,
    },
  );
};

export { assertOptionValues, readArgv, type ArgvReading };
