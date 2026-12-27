import { argvSchema, isJsonArray, isString, parseWithSchema, redactTyped } from '@tasdiq/contracts';
import * as Effect from 'effect/Effect';

import { LocalError, type CallerPath } from '../../errors/index.js';
import { parseJsonText } from '../../internal/source-text.js';

/** Parses an unambiguous JSON argv array. */
const parseArgvJson = Effect.fn('parseArgvJson')(function* (value: string) {
  const parsed = yield* parseJsonText(value, {
    path: '--argv-json',
    hint: 'Pass a JSON array of strings.',
  });

  const argv = parseWithSchema(argvSchema, parsed);

  if (!argv.ok) {
    // A list of strings can only break the rule about the program itself.
    if (isJsonArray(parsed) && parsed.length > 0 && parsed.every(isString))
      return yield* new LocalError('cli_usage', 'The program in `--argv-json` must be fixed.', {
        path: '--argv-json',
        hint: 'Put {{input}} in one of its arguments or in --stdin.',
      });

    return yield* new LocalError('cli_usage', '`--argv-json` must be a non-empty string array.', {
      path: '--argv-json',
      hint: 'Pass a JSON array containing at least one string.',
    });
  }

  return argv.value;
});

/** Parses a positive duration expressed as milliseconds, seconds, or minutes. */
const parseDuration = Effect.fn('parseDuration')(function* (value: string, path: CallerPath) {
  const match = /^(\d+)(ms|s|m)$/u.exec(value);
  const amount = match?.[1] === undefined ? 0 : Number(match[1]);
  const unit = match?.[2];
  const multiplier = unit === 'm' ? 60_000 : unit === 's' ? 1_000 : 1;
  const milliseconds = amount * multiplier;

  if (!Number.isSafeInteger(milliseconds) || milliseconds <= 0) {
    const digits = /^\s*(\d+)/u.exec(value)?.[1];
    const example = digits === undefined || Number(digits) === 0 ? '5' : digits;

    const problem =
      match === null
        ? `"${redactTyped(value)}" ${value === digits ? 'has no unit' : 'is not a duration'}.`
        : `"${value}" is not a usable duration.`;

    return yield* new LocalError('cli_usage', problem, {
      path,
      hint: `Write a whole number above zero and its unit, such as ${path} ${example}s, 500ms or 2m.`,
    });
  }

  return milliseconds;
});

export { parseArgvJson, parseDuration };
