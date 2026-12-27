import {
  parseWithSchemaSync,
  COMMAND_REQUEST_SCHEMA_ID,
  CLI_HELP_SCHEMA_ID,
  cliHelpSchema,
  type CliHelp,
  type MetricPreset,
} from '@tasdiq/contracts';
import { Help, type Argument, type Command, type Option } from 'commander';

import { collect, isSharedOption, requestContextFlags } from '../commands/shared/cli-options.js';
import { commandLine, getCommandPath, listDescendants } from './command-path.js';

type CliOptionHelpMetadata = {
  conflicts?: readonly string[];
  implies?: readonly string[];
};

type CliCommandHelpMetadata = {
  aliasFor?: string;
  examples: readonly string[];
  constraints?: readonly string[];
  presets?: readonly MetricPreset[];
  /** Where a caller with a URL should go, for a command that takes none by itself. */
  urlHint?: string;
  /** Set for a command with `--from-json`. */
  readsRequest?: boolean;
  options?: Readonly<Record<string, CliOptionHelpMetadata>>;
};

type HelpOption = NonNullable<CliHelp['common_options']>[number];

type HelpArgument = NonNullable<CliHelp['command']['arguments']>[number];

const metadataByCommand = new WeakMap<Command, CliCommandHelpMetadata>();

/** Associates structured metadata that Commander does not retain on public fields. */
const setCliCommandHelpMetadata = (command: Command, metadata: CliCommandHelpMetadata): void => {
  metadataByCommand.set(command, metadata);
};

/** Reads where a caller with a URL should go, for the errors about one in the wrong place. */
const urlHint = (command: Command): string | undefined => metadataByCommand.get(command)?.urlHint;

/** Records help for a command that accepts either flags or one complete `--from-json` request. */
const setMutationHelp = (
  command: Command,
  help: Omit<CliCommandHelpMetadata, 'aliasFor' | 'readsRequest'>,
): void => {
  setCliCommandHelpMetadata(command, { ...help, readsRequest: true });
};

/** Keeps a list only when it has something to say. */
const nonEmpty = <Item>(items: readonly Item[] | undefined): readonly Item[] | undefined =>
  items === undefined || items.length === 0 ? undefined : items;

const argumentUsage = (argument: Argument): string => {
  const name = `${argument.name()}${argument.variadic ? '...' : ''}`;

  return argument.required ? `<${name}>` : `[${name}]`;
};

const toArgumentHelp = (argument: Argument): Partial<HelpArgument> => ({
  usage: argumentUsage(argument),
  description: argument.description || undefined,
  choices: nonEmpty(argument.argChoices),
  // SAFETY: Every registered default is JSON, and cliHelpSchema validates the finished document.
  default: argument.defaultValue as HelpArgument['default'],
});

const toOptionHelp = (command: Command, option: Option): Partial<HelpOption> => {
  const metadata = metadataByCommand.get(command)?.options?.[option.name()];

  // Metadata names options without dashes, and arguments, which have no flag, by their name.
  const toFlag = (name: string): string =>
    command.options.find((each) => each.name() === name)?.long ?? name;

  return {
    flags: option.flags,
    description: option.description,
    required: option.mandatory || undefined,
    repeatable: option.variadic || option.parseArg === collect || undefined,
    choices: nonEmpty(option.argChoices),
    // SAFETY: Every registered default is JSON, and cliHelpSchema validates the finished document.
    default: option.defaultValue as HelpOption['default'],
    conflicts: nonEmpty(metadata?.conflicts)?.map(toFlag),
    implies: nonEmpty(metadata?.implies)?.map(toFlag),
  };
};

/** Lists the command's constraints, ending with the one that every request file shares. */
const listConstraints = (
  command: Command,
  { constraints = [], readsRequest = false }: CliCommandHelpMetadata,
): string[] => [
  ...constraints,
  ...(readsRequest
    ? [
        `--from-json replaces every other argument and option except ${requestContextFlags(command).join(', ')}.`,
      ]
    : []),
];

/** Names a command in JSON results by its dotted path; an alias reports the command it runs. */
const resultCommandName = (command: Command): string =>
  metadataByCommand.get(command)?.aliasFor ?? (getCommandPath(command).join('.') || 'cli');

const usageLine = (command: Command): string => `${commandLine(command)} ${command.usage()}`.trim();

/** Every option that commands below `command` share, described once. */
const collectSharedOptions = (command: Command): Partial<HelpOption>[] => {
  const byFlag = new Map<string, Partial<HelpOption>>();

  for (const each of [command, ...listDescendants(command)]) {
    for (const option of each.options.filter(isSharedOption)) {
      if (!byFlag.has(option.name())) byFlag.set(option.name(), toOptionHelp(each, option));
    }
  }

  return [...byFlag.values()];
};

/**
 * Describes one command for machines. A group gets one line per command below it, because the
 * full detail of all of them costs an agent about 40,000 tokens.
 */
const createCliHelp = (command: Command): CliHelp => {
  const metadata = metadataByCommand.get(command);
  const leaves = listDescendants(command).filter(({ commands }) => commands.length === 0);

  const help = {
    schema: CLI_HELP_SCHEMA_ID,
    command: {
      path: getCommandPath(command),
      usage: usageLine(command),
      summary: command.description(),
      alias_for: metadata?.aliasFor,
      arguments: nonEmpty(command.registeredArguments)?.map(toArgumentHelp),
      options: nonEmpty(command.options.filter((option) => !isSharedOption(option)))?.map(
        (option) => toOptionHelp(command, option),
      ),
      constraints:
        metadata === undefined ? undefined : nonEmpty(listConstraints(command, metadata)),
      request_schema: metadata?.readsRequest === true ? COMMAND_REQUEST_SCHEMA_ID : undefined,
      examples: metadata?.examples,
      presets: metadata?.presets,
    },
    common_options: nonEmpty(collectSharedOptions(command)),
    commands: nonEmpty(leaves)?.map((leaf) => ({
      usage: usageLine(leaf),
      summary: leaf.description(),
    })),
  };

  // JSON drops the fields that are undefined, which the schema rejects.
  return parseWithSchemaSync(cliHelpSchema, JSON.parse(JSON.stringify(help)));
};

const renderPreset = (preset: MetricPreset, index: number): string => {
  const list = (names: readonly string[]): string => names.join(', ') || 'none';

  return [
    `  ${preset.id}${index === 0 ? ' (default)' : ''}`,
    `    ${preset.description}`,
    `    required: ${list(preset.required_inputs)}; configurable: ${list(preset.configurable_fields)}`,
  ].join('\n');
};

/** Adds examples, constraints and presets to the terminal help Commander formats. */
const formatHelp = (command: Command, helper: Help): string => {
  const metadata = metadataByCommand.get(command);
  const text = Help.prototype.formatHelp.call(helper, command, helper).trimEnd();

  if (metadata === undefined) return `${text}\n`;

  const section = (title: string, lines: readonly string[]): string[] =>
    lines.length === 0 ? [] : [`${title}:\n${lines.join('\n')}`];

  return `${[
    text,
    ...section('Presets', metadata.presets?.map(renderPreset) ?? []),
    ...section(
      'Notes',
      listConstraints(command, metadata).map((note) => `  ${note}`),
    ),
    ...section(
      'Examples',
      metadata.examples.map((example) => `  ${example}`),
    ),
  ].join('\n\n')}\n`;
};

export {
  createCliHelp,
  formatHelp,
  resultCommandName,
  setCliCommandHelpMetadata,
  setMutationHelp,
  urlHint,
  type CliCommandHelpMetadata,
};
