import type { CliWarning, JsonValue } from '@attest/contracts';
import * as Effect from 'effect/Effect';

import { LocalError } from '../../errors/index.js';
import { parseJsonText } from '../../internal/source-text.js';

/** An opening brace, bracket or quote says that the author meant JSON. */
const looksLikeJson = (value: string): boolean => /^\s*[{["]/u.test(value);

const isJson = (value: string): boolean => {
  try {
    JSON.parse(value);

    return true;
  } catch {
    return false;
  }
};

const isPlainText = (value: string): boolean =>
  value.trim().length > 0 && !looksLikeJson(value) && !isJson(value);

type JsonFlagOptions = {
  /** What comes before the JSON inside the argument, such as `status=` in `--attribute status=<json>`. */
  prefix?: string;
  /** Builds the JSON that plain text most likely stands for. The default is a JSON string. */
  fromText?: (text: string) => JsonValue;
};

/** Longest text a hint repeats; beyond it an example is easier to read than the author's own words. */
const ECHO_LIMIT = 200;

/** Quotes one argument for a POSIX shell. */
const quoteArgument = (value: string): string => `'${value.replaceAll("'", String.raw`'\''`)}'`;

/** Shows the exact argument to type when the value is plain text, else how JSON looks in a shell. */
const jsonHint = (
  value: string,
  path: string,
  { fromText = (text) => text, prefix = '' }: JsonFlagOptions,
): string => {
  const write = (json: JsonValue) => `${path} ${quoteArgument(prefix + JSON.stringify(json))}`;

  return looksLikeJson(value) || value.trim() === '' || value.length > ECHO_LIMIT
    ? `Text needs double quotes, such as ${write(fromText('some text'))}. An object looks like ${write({ key: 'value' })}.`
    : `For text, write ${write(fromText(value))}.`;
};

/** Parses a flag that takes only JSON. */
const parseJsonFlag = Effect.fn('parseJsonFlag')(function* (
  value: string,
  path: string,
  options: JsonFlagOptions = {},
) {
  return yield* parseJsonText(value, { path, hint: jsonHint(value, path, options) });
});

/**
 * Parses a flag that holds a case value. Most inputs are text, so a value that is not JSON and
 * does not look like it is read as text, and `plainTextWarnings` says so in the output.
 */
const readValueFlag = (value: string, path: string): Effect.Effect<JsonValue, LocalError> =>
  isPlainText(value) ? Effect.succeed(value) : parseJsonFlag(value, path);

/** Warns about each flag that `readValueFlag` read as text. */
const plainTextWarnings = (flags: Readonly<Record<string, string | undefined>>): CliWarning[] =>
  Object.entries(flags).flatMap(([path, value]) =>
    value !== undefined && isPlainText(value)
      ? [
          {
            code: 'value_read_as_text',
            message: `${path} is not JSON, so it was read as text.`,
          },
        ]
      : [],
  );

export { parseJsonFlag, plainTextWarnings, readValueFlag };
