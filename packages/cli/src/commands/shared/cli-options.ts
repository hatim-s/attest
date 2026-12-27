import type { CallerPath } from '@tasdiq/local';
import { optionFlag } from '../../errors/caller-path.js';
import { COMMAND_REQUEST_SCHEMA_ID } from '@tasdiq/contracts';
import { Option, type Command } from 'commander';

import { TasdiqCliError } from '../../errors/cli-error.js';
import { commandLine } from '../../help/command-path.js';
import type { CliInteraction } from './cli-interaction.js';
import type { PromptContext } from './required-input.js';

type CommonCliOptions = {
  nonInteractive?: boolean;
  output?: 'human' | 'json';
  project?: string;
};

type MutationCliOptions = CommonCliOptions & {
  dryRun?: boolean;
  fromJson?: string;
  ifProjectHash?: string;
  yes?: boolean;
};

/** Leaf options that may also be written before the command path. */
const commonOptions = new WeakSet<Option>();

/** Marks a leaf option as one the root `--project`, `--output`, or `--non-interactive` feeds. */
const commonOption = (option: Option): Option => {
  commonOptions.add(option);

  return option;
};

/** The options that may stand next to `--from-json`. They are about the call, not the request. */
const REQUEST_CONTEXT_OPTIONS: ReadonlySet<string> = new Set([
  'project',
  'output',
  'non-interactive',
]);

/** Mutation controls are carried by the document but are not resource authoring fields. */
const REQUEST_CONTROL_OPTIONS: ReadonlySet<string> = new Set([
  ...REQUEST_CONTEXT_OPTIONS,
  'from-json',
  'dry-run',
  'if-project-hash',
  'yes',
]);

/** Reports the options that many commands share, which help describes apart from a command's own. */
const isSharedOption = (option: Option): boolean => REQUEST_CONTROL_OPTIONS.has(option.name());

/** Names the flags of one command that may stand next to its `--from-json`. */
const requestContextFlags = (command: Command): CallerPath[] =>
  command.options.filter((option) => REQUEST_CONTEXT_OPTIONS.has(option.name())).map(optionFlag);

/**
 * Lists the arguments and flags given next to `--from-json` that the request itself holds, as the
 * caller typed them. Commander keeps authored arguments, including empty strings, apart from
 * defaults.
 */
const requestOverlaps = (command: Command): CallerPath[] => [
  ...command.registeredArguments
    .filter((_, index) => index < command.args.length)
    .map((argument): CallerPath => `<${argument.name()}>`),
  ...command.options
    .filter(
      (option) => option.name() !== 'from-json' && !REQUEST_CONTEXT_OPTIONS.has(option.name()),
    )
    .filter((option) =>
      ['cli', 'implied'].includes(command.getOptionValueSource(option.attributeName()) ?? ''),
    )
    .map(optionFlag),
];

/** Collects a repeatable option; help reports every option parsed by it as repeatable. */
const collect = (value: string, previous: string[] | undefined): string[] => [
  ...(previous ?? []),
  value,
];

/** Builds the `--project` option shared by the root program and project-reading commands. */
const projectOption = (): Option =>
  new Option('--project <dir>', 'explicit Tasdiq project directory');

/** Builds an `--output` format option; eval run adds `jsonl` to the default choices. */
const outputOption = (
  description = 'output format; json never prompts',
  choices: readonly string[] = ['human', 'json'],
): Option => new Option('--output <format>', description).choices(choices);

/** Builds the `--non-interactive` switch with a description of what fails instead of prompting. */
const nonInteractiveOption = (
  description = 'disable prompts and fail when required input is missing',
): Option => new Option('--non-interactive', description);

/** Commander puts its own help option outside every group, unless a command sets it again. */
const HELP_OPTION = ['-h, --help', 'display help for command'] as const;

/** Adds the common project, output, and prompt controls used by resource commands. */
const addCommonOptions = (command: Command): Command =>
  command
    .addOption(commonOption(projectOption()))
    .addOption(commonOption(outputOption()))
    .addOption(commonOption(nonInteractiveOption()));

/** Adds transactional request controls on top of the common resource options. */
const addMutationOptions = (command: Command): Command =>
  addCommonOptions(command)
    .option('--dry-run', 'validate and show the semantic diff without writing')
    .option('--yes', 'accept confirmation prompts without inventing missing values')
    .option('--from-json <path|->', 'read one command request from a file or stdin')
    .option('--if-project-hash <sha256>', 'fail if the project changed since it was read');

/**
 * Copies common flags written before the command path onto the leaf, so actions read one
 * options object. The same flag in both positions is ambiguous and rejected, and so is a
 * `--project` for a command that reads no project, which would otherwise be ignored.
 */
const inheritCommonOptions = (program: Command, leaf: Command): void => {
  if (
    program.getOptionValueSource('project') === 'cli' &&
    !leaf.options.some((option) => option.name() === 'project')
  )
    throw new TasdiqCliError('cli_usage', `${commandLine(leaf)} does not take --project.`, {
      path: '--project',
      hint: 'Leave out --project. This command reads no project.',
    });

  for (const option of leaf.options) {
    if (!commonOptions.has(option)) continue;
    const name = option.attributeName();

    if (program.getOptionValueSource(name) !== 'cli') continue;

    if (leaf.getOptionValueSource(name) === 'cli') {
      throw new TasdiqCliError(
        'cli_usage',
        `Common option ${optionFlag(option)} was provided twice.`,
        {
          path: optionFlag(option),
        },
      );
    }

    const value: unknown = program.getOptionValue(name);

    // The root takes every format that any command writes, so the command checks its own.
    if (option.argChoices !== undefined && !option.argChoices.includes(String(value))) {
      throw new TasdiqCliError(
        'cli_usage',
        `${commandLine(leaf)} does not take ${optionFlag(option)} ${String(value)}.`,
        {
          path: optionFlag(option),
          hint: `Use ${option.argChoices.join(' or ')}.`,
        },
      );
    }

    leaf.setOptionValueWithSource(name, value, 'implied');
  }
};

const outputFormat = (options: CommonCliOptions): 'human' | 'json' => options.output ?? 'human';

/**
 * The one way to build a prompt context, cancelled by `signal`. Prompts are allowed only for
 * human output without a JSON request, on a real terminal outside CI.
 */
const promptContext = (
  options: { fromJson?: string; nonInteractive?: boolean; output?: string },
  interaction: CliInteraction,
  signal: AbortSignal,
): PromptContext => ({
  interactive:
    options.nonInteractive !== true &&
    (options.output ?? 'human') === 'human' &&
    options.fromJson === undefined &&
    !interaction.ci &&
    interaction.inputIsTTY &&
    interaction.outputIsTTY,
  prompt: interaction.prompt,
  signal,
});

/** Builds the request envelope fields that the mutation flags map to. */
type MutationRequestControls<TCommand extends string> = {
  schema: typeof COMMAND_REQUEST_SCHEMA_ID;
  command: TCommand;
  dry_run?: boolean;
  if_project_hash?: string;
  yes?: boolean;
};

const mutationRequestFields = <TCommand extends string>(
  command: TCommand,
  options: MutationCliOptions,
): MutationRequestControls<TCommand> => {
  const fields: MutationRequestControls<TCommand> = { schema: COMMAND_REQUEST_SCHEMA_ID, command };

  if (options.dryRun !== undefined) fields.dry_run = options.dryRun;

  if (options.ifProjectHash !== undefined) fields.if_project_hash = options.ifProjectHash;

  if (options.yes !== undefined) fields.yes = options.yes;

  return fields;
};

export {
  HELP_OPTION,
  addCommonOptions,
  addMutationOptions,
  collect,
  commonOption,
  inheritCommonOptions,
  isSharedOption,
  mutationRequestFields,
  nonInteractiveOption,
  outputFormat,
  outputOption,
  projectOption,
  promptContext,
  requestContextFlags,
  requestOverlaps,
  type CommonCliOptions,
  type MutationCliOptions,
};
