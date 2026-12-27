import type { EvalOutputMode } from '@attest/contracts';
import type { Command, Option } from 'commander';

import { AttestCliError } from '../../errors/cli-error.js';

type MissingValue = { option: Option; followedBy: string };

/** What the command line says before Commander validates it. */
type ArgvReading = {
  /** The deepest registered command the line names. */
  leaf: Command;
  /** The machine output mode asked for, wherever `--output` stands. */
  output: Exclude<EvalOutputMode, 'human'> | undefined;
  /** The first option followed by another flag instead of its value. */
  missingValue: MissingValue | undefined;
};

const flagOf = (token: string): string => token.split('=', 1)[0] ?? token;

const findOption = (commands: readonly Command[], token: string): Option | undefined =>
  commands
    .flatMap(({ options }) => options)
    .find(({ long, short }) => long === flagOf(token) || short === token);

/** Commander registers `--help` outside `options`. */
const isKnownFlag = (commands: readonly Command[], token: string): boolean =>
  token === '--' || token === '--help' || findOption(commands, token) !== undefined;

const toMachineOutput = (value: string | undefined): ArgvReading['output'] =>
  value === 'json' || value === 'jsonl' ? value : undefined;

/**
 * Walks the command line with the registered grammar and runs nothing. Commander takes the token
 * after a value option as its value even when that token is a flag, so `--case --output json`
 * would run in human mode with a case named `--output`. Here a registered flag is never a value;
 * `--case=--output` still passes one on purpose.
 */
const readArgv = (program: Command, argv: readonly string[]): ArgvReading => {
  let leaf = program;
  let output: ArgvReading['output'];
  let missingValue: MissingValue | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] ?? '';

    if (token === '--') break;

    if (token.startsWith('--output=')) {
      output = toMachineOutput(token.slice('--output='.length));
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

    if (isKnownFlag(known, value)) {
      missingValue ??= { option, followedBy: value };
      continue;
    }

    if (option.long === '--output') output = toMachineOutput(value);
    index += 1;
  }

  return { leaf, output, missingValue };
};

/** Rejects a line where a flag stands in the place of an option value. */
const assertOptionValues = ({ missingValue }: ArgvReading): void => {
  if (missingValue === undefined) return;
  const { followedBy, option } = missingValue;

  throw new AttestCliError(
    'cli_usage',
    `Option \`${option.flags}\` needs a value, but \`${followedBy}\` follows it.`,
    {
      path: option.long,
      hint: `Write the value after ${option.long}. If the value is \`${followedBy}\` itself, write \`${option.long}=${followedBy}\`.`,
    },
  );
};

export { assertOptionValues, readArgv, type ArgvReading };
