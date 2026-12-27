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

/** A JSON string, for a flag that takes any value. */
const TEXT_EXAMPLE = '"your text"';

/**
 * Parses a flag that takes only JSON. The error shows a fixed `example` of the argument and never
 * the value that was typed, because that can be a credential.
 */
const parseJsonFlag = Effect.fn('parseJsonFlag')(function* (
  value: string,
  path: string,
  example = TEXT_EXAMPLE,
) {
  return yield* parseJsonText(value, {
    path,
    hint: `Text needs double quotes inside the single quotes, such as ${path} '${example}'.`,
  });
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
