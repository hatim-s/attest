import type { CallerPath } from '@attest/local';
import type { Command, Option } from 'commander';

/** Request fields whose flag or argument has another name. */
const FIELD_ALIASES = new Map([
  ['case_import', 'cases'],
  ['connect_ms', 'connect-timeout'],
  ['delay_ms', 'retry-delay'],
  ['failure_values', 'poll-failure'],
  ['first_byte_ms', 'first-byte-timeout'],
  ['idle_ms', 'body-timeout'],
  ['mapping', 'map'],
  ['maximum_failed_cases', 'max-failures'],
  ['minimum_pass_rate', 'min-pass-rate'],
  ['placeholders', 'map-body'],
  ['request_bytes', 'request-cap-bytes'],
  ['response_bytes', 'response-cap-bytes'],
  ['result_pointer', 'response-pointer'],
  ['success_values', 'poll-success'],
]);

/** The unit and kind words that a request field has and its flag leaves out. */
const FIELD_SUFFIX = /_(?:ids?|ms|path|run_id)$/u;

const kebab = (field: string): string => field.replaceAll('_', '-');

/** An option as errors name it: `--store`, without its value. */
const optionFlag = (option: Option): `--${string}` => `--${option.name()}`;

/** The words an option answers to: its name's parts and its value, as `url` in `--http <url>`. */
const optionWords = (option: Option): string[] =>
  option.flags
    .split(/[^A-Za-z0-9]+/u)
    .filter((word) => word.length > 1)
    .map((word) => word.toLowerCase());

/** The names that a field may have on the command line, from the most to the least exact. */
const candidateNames = (field: string, parent: string | undefined): string[] => {
  const alias = FIELD_ALIASES.get(field);

  return [
    ...(field === 'id' && parent !== undefined ? [`${kebab(parent)}-id`] : []),
    ...(alias === undefined ? [] : [alias]),
    ...(parent === 'polling' ? [`poll-${kebab(field.replace(FIELD_SUFFIX, ''))}`] : []),
    kebab(field),
    kebab(field).replace(/s$/u, ''),
    kebab(field.replace(FIELD_SUFFIX, '')),
  ];
};

const findNamed = (command: Command, name: string): CallerPath | undefined => {
  if (command.registeredArguments.some((argument) => argument.name() === name)) return `<${name}>`;

  return command.options.some((option) => option.name() === name) ? `--${name}` : undefined;
};

/** Finds the one option in use whose words hold every word of the field, as `--http <url>`. */
const findUsedOption = (command: Command, field: string): CallerPath | undefined => {
  const wanted = field.toLowerCase().split('_');

  const used = command.options.filter(
    (option) =>
      command.getOptionValueSource(option.attributeName()) === 'cli' &&
      wanted.every((word) => optionWords(option).includes(word)),
  );

  const [only] = used;

  return used.length === 1 && only !== undefined ? optionFlag(only) : undefined;
};

/**
 * Names what the caller typed. Commands report a problem with a request as a JSON pointer, which is
 * right when the request came from `--from-json`. When flags and arguments built the request, this
 * finds the one that filled the field, or the nearest field around it. A field that no flag fills
 * has no path.
 */
const toCallerPath = (path: string | undefined, command: Command): string | undefined => {
  if (path === undefined || !path.startsWith('/')) return path;

  if (command.getOptionValue('fromJson') !== undefined) return path;
  const fields = path.slice(1).split('/');

  for (let index = fields.length - 1; index >= 0; index -= 1) {
    const field = fields[index] ?? '';

    if (/^\d*$/u.test(field)) continue;

    const named = candidateNames(field, fields[index - 1])
      .map((name) => findNamed(command, name))
      .find((candidate) => candidate !== undefined);

    const found =
      named ??
      findUsedOption(command, field) ??
      // Imports take the new id as `--as`.
      (field.endsWith('_id') ? findNamed(command, 'as') : undefined);

    if (found !== undefined) return found;
  }

  return undefined;
};

export { optionFlag, optionWords, toCallerPath };
