import type { CallerPath } from '@attest/local';
import {
  looksLikeToken,
  parseWithSchema,
  REDACTED,
  splitJsonPointer,
  toJsonPointer,
  type CliError,
} from '@attest/contracts';
import * as Schema from 'effect/Schema';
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
  ['story', 'turn'],
  ['success_values', 'poll-success'],
]);

/** The unit and kind words that a request field has and its flag leaves out. */
const FIELD_SUFFIX = /_(?:ids?|ms|path|run_id)$/u;

const kebab = (field: string): string => field.replaceAll('_', '-');

/** An option as errors name it: `--store`, without its value. */
const optionFlag = (option: Option): `--${string}` => `--${option.name()}`;

/**
 * Cuts a flag that a person typed down to its name, because what is attached to it is a value:
 * `--api-key=secret` is `--api-key`, and `-psecret` is `-p`.
 */
const typedOptionName = (flag: string): string => {
  const name = /^(?:--[\w-]+|-\w)/u.exec(flag)?.[0] ?? '';

  return looksLikeToken(name.replace(/^-+/u, '')) ? REDACTED : name;
};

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
    ...(parent === undefined ? [] : [`${kebab(parent)}-${kebab(field)}`]),
    kebab(field),
    kebab(field).replace(/s$/u, ''),
    kebab(field.replace(FIELD_SUFFIX, '')),
  ];
};

const findNamed = (command: Command, name: string): CallerPath | undefined => {
  if (command.registeredArguments.some((argument) => argument.name() === name)) return `<${name}>`;

  return command.options.some((option) => option.name() === name) ? `--${name}` : undefined;
};

const isUsed = (command: Command, option: Option): boolean =>
  command.getOptionValueSource(option.attributeName()) === 'cli';

/**
 * Finds the one option in use whose words hold every word of the field, as `--http <url>`. When
 * several take a URL, the field around it decides, as `readiness` for `--readiness-http <url>`.
 */
const findUsedOption = (
  command: Command,
  field: string,
  parent: string | undefined,
): CallerPath | undefined => {
  const wanted = field.toLowerCase().split('_');

  const matches = command.options.filter(
    (option) =>
      isUsed(command, option) && wanted.every((word) => optionWords(option).includes(word)),
  );

  const closest =
    matches.length > 1 && parent !== undefined
      ? matches.filter((option) => optionWords(option).includes(parent))
      : matches;

  const [only] = closest;

  return closest.length === 1 && only !== undefined ? optionFlag(only) : undefined;
};

/**
 * Finds the option whose JSON value holds a field, and the pointer to the field inside that value:
 * `/case/story/turns/0/generate` is `/generate` in `--turn`. The outermost option wins, because a
 * field inside a value can have the name of another option.
 */
const findJsonValue = (
  fields: readonly string[],
  command: Command,
): { flag: CallerPath; field: string; position: number | undefined } | undefined => {
  const flagAt = (index: number): string | undefined =>
    candidateNames(fields[index] ?? '', fields[index - 1])
      .map((name) => findNamed(command, name))
      .find((candidate) => candidate !== undefined);

  for (const index of fields.keys()) {
    const flag = flagAt(index);

    const option = command.options.find(
      (candidate) =>
        optionFlag(candidate) === flag &&
        candidate.flags.endsWith('<json>') &&
        isUsed(command, candidate),
    );

    if (option === undefined) continue;
    let inner = index + 1;

    // `story` and the `turns` inside it both come from `--turn`.
    while (inner < fields.length && flagAt(inner) === flag) inner += 1;
    const values: unknown = command.getOptionValue(option.attributeName());
    const isRepeatable = Array.isArray(values);
    const field = toJsonPointer(fields.slice(isRepeatable ? inner + 1 : inner));

    return field === ''
      ? undefined
      : {
          flag: optionFlag(option),
          field,
          position: isRepeatable && values.length > 1 ? Number(fields[inner]) + 1 : undefined,
        };
  }
};

/**
 * Names what the caller typed. Commands report a problem with a request as a JSON pointer, which is
 * right when the request came from `--from-json`. When flags and arguments built the request, this
 * finds the one that filled the field, or the nearest field around it. A field that no flag fills
 * came from the source when the command imports one, and keeps its pointer. Otherwise it has no path.
 */
const toCallerPath = (path: string | undefined, command: Command): string | undefined => {
  if (path === undefined || !path.startsWith('/')) return path;

  if (command.getOptionValue('fromJson') !== undefined) return path;
  const fields = splitJsonPointer(path);
  const inJson = findJsonValue(fields, command);

  if (inJson !== undefined) return inJson.flag;

  for (let index = fields.length - 1; index >= 0; index -= 1) {
    const field = fields[index] ?? '';

    if (/^\d*$/u.test(field)) continue;

    const named = candidateNames(field, fields[index - 1])
      .map((name) => findNamed(command, name))
      .find((candidate) => candidate !== undefined);

    const found =
      named ??
      // The fields around it are too general: `agent` would find the agent id of an import.
      (index === fields.length - 1
        ? findUsedOption(command, field, fields[index - 1])
        : undefined) ??
      // Imports take the new id as `--as`.
      (field.endsWith('_id') ? findNamed(command, 'as') : undefined);

    if (found !== undefined) return found;
  }

  return findNamed(command, 'source') === undefined ? undefined : path;
};

/** Names the place of a problem for a person: a flag, or `/generate in --turn` inside its JSON. */
const describePlace = (pointer: string, path: string, command: Command): string => {
  const inJson = pointer.startsWith('/')
    ? findJsonValue(splitJsonPointer(pointer), command)
    : undefined;

  if (inJson === undefined) return path;
  const { field, flag, position } = inJson;

  return `${field} in ${flag}${position === undefined ? '' : ` number ${String(position)}`}`;
};

/** The list of problems with a request or with a file, which have the same shape. */
const problemDetailsSchema = Schema.Struct({
  diagnostics: Schema.Array(Schema.Struct({ message: Schema.String, path: Schema.String })),
});

/**
 * Says what the caller typed in every place where the error points into a request that they never
 * saw: its path, its message and the list of problems.
 */
const nameTypedInput = (error: CliError, command: Command): CliError => {
  const { details, message, path: pointer } = error;
  const path = toCallerPath(pointer, command);

  if (pointer === undefined || path === pointer) return error;
  const listed = parseWithSchema(problemDetailsSchema, details);
  // An error about a request points at its first problem. The problems of a file have paths in it.
  const isRequest = listed.ok && listed.value.diagnostics[0]?.path === pointer;

  return {
    ...error,
    path,
    // A field name can hold `$&`, which a plain replacement string would expand.
    message:
      path === undefined
        ? message
        : message.replace(pointer, () => describePlace(pointer, path, command)),
    details: isRequest
      ? {
          diagnostics: listed.value.diagnostics.map((entry) => {
            const typed = toCallerPath(entry.path, command) ?? entry.path;
            const location = describePlace(entry.path, typed, command);

            const named = { ...entry, path: typed };

            return location === typed ? named : { ...named, location };
          }),
        }
      : details,
  };
};

export { nameTypedInput, optionFlag, optionWords, toCallerPath, typedOptionName };
