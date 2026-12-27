import * as Effect from 'effect/Effect';

import { environmentNameSchema, parseWithSchema } from '@attest/contracts';

import { LocalError } from '../../errors/index.js';

/** Parses repeatable `NAME=VALUE` flags into a record; a repeated name keeps the last value. */
const parseNameValuePairs = Effect.fn('parseNameValuePairs')(function* (
  values: readonly string[],
  path: string,
  hint: string,
) {
  const pairs: Record<string, string> = {};

  for (const value of values) {
    const separator = value.indexOf('=');
    const name = value.slice(0, separator).trim();
    const content = value.slice(separator + 1).trim();

    if (separator <= 0 || name.length === 0 || content.length === 0) {
      // The rejected text can be a pasted secret, so the message never repeats it.
      return yield* new LocalError('cli_usage', `A ${path} value is not a NAME=VALUE pair.`, {
        path,
        hint,
      });
    }

    pairs[name] = content;
  }

  return pairs;
});

/**
 * Parses repeatable `TARGET=SOURCE_ENV` flags into environment secret references. Only the
 * environment variable name is stored; the secret value is read at invocation time. A source that
 * is no variable name is probably the secret itself, so it is refused without being repeated.
 */
const parseSecretBindings = Effect.fn('parseSecretBindings')(function* (
  values: readonly string[],
  path: string,
) {
  const pairs = yield* parseNameValuePairs(
    values,
    path,
    'Use TARGET_NAME=SOURCE_ENV; only the environment variable name is stored.',
  );

  if (Object.values(pairs).some((source) => !parseWithSchema(environmentNameSchema, source).ok))
    return yield* new LocalError(
      'cli_usage',
      `${path} needs the NAME of an environment variable, not its value.`,
      { path, hint: `Set the variable, then pass ${path} TARGET_NAME=VARIABLE_NAME.` },
    );

  return Object.fromEntries(
    Object.entries(pairs).map(([target, source]) => [target, { from_env: source }]),
  );
});

export { parseNameValuePairs, parseSecretBindings };
