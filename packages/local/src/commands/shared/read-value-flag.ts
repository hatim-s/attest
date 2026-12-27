import type { CliWarning, JsonValue } from '@attest/contracts';
import * as Effect from 'effect/Effect';

import { LocalError, type CallerPath } from '../../errors/index.js';
import { looksLikeJson, parseJsonText } from '../../internal/source-text.js';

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

/** A JSON string, for a flag that takes any value. */
const TEXT_EXAMPLE = '"your text"';

/**
 * Parses a flag that takes only JSON. The error shows a fixed `example` of the argument and never
 * the value that was typed, because that can be a credential.
 */
const parseJsonFlag = Effect.fn('parseJsonFlag')(function* (
  value: string,
  path: CallerPath,
  example = TEXT_EXAMPLE,
) {
  return yield* parseJsonText(value, {
    path,
    hint: `Text needs double quotes inside the single quotes, such as ${path} '${example}'.`,
  });
});

/**
 * Parses a flag that holds a case value. Most inputs are text, so a value that is not JSON and
 * does not look like it is read as text. `plainTextWarnings` reports the doubtful ones.
 */
const readValueFlag = (value: string, path: CallerPath): Effect.Effect<JsonValue, LocalError> =>
  isPlainText(value) ? Effect.succeed(value) : parseJsonFlag(value, path);

/**
 * Text that was probably meant as JSON: a word in single quotes, a quoted key without the brace in
 * front, or a constant that JSON spells in another way. Ordinary text is what most agents take, so it gets no warning.
 */
const resemblesJson = (value: string): boolean =>
  /^\s*'[^']*'\s*(?::|$)|"\s*:|^\s*(?:true|false|null|none|nan|undefined)\s*$/iu.test(value);

/** Warns about each flag that `readValueFlag` read as text although it resembles JSON. */
const plainTextWarnings = (flags: Readonly<Record<string, string | undefined>>): CliWarning[] =>
  Object.entries(flags).flatMap(([path, value]) =>
    value !== undefined && isPlainText(value) && resemblesJson(value)
      ? [
          {
            code: 'value_read_as_text',
            message: `${path} looks like JSON but is not valid JSON, so it was read as text.`,
          },
        ]
      : [],
  );

export { parseJsonFlag, plainTextWarnings, readValueFlag };
