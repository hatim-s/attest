import * as Effect from 'effect/Effect';

import { LocalError, type CallerPath } from '../../errors/index.js';

const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;

/** Parses repeatable `NAME=VALUE` flags into a record; a repeated name keeps the last value. */
const parseNameValuePairs = Effect.fn('parseNameValuePairs')(function* (
  values: readonly string[],
  path: CallerPath,
  hint: string,
) {
  const pairs: Record<string, string> = {};

  for (const value of values) {
    const separator = value.indexOf('=');
    const name = value.slice(0, separator).trim();
    const content = value.slice(separator + 1).trim();

    if (separator <= 0 || name.length === 0 || content.length === 0) {
      return yield* new LocalError('cli_usage', `Invalid ${path} value: ${value}.`, { path, hint });
    }

    pairs[name] = content;
  }

  return pairs;
});

/**
 * Parses repeatable `TARGET=SOURCE_ENV` flags into environment secret references. Only the
 * environment variable name is stored; the secret value is read at invocation time. For `--env`
 * the target is a variable too, so a bare `NAME` means `NAME=NAME`, as in Docker.
 */
const parseSecretBindings = Effect.fn('parseSecretBindings')(function* (
  values: readonly string[],
  path: CallerPath,
) {
  const pairs = yield* parseNameValuePairs(
    path === '--env'
      ? values.map((value) => (ENVIRONMENT_NAME.test(value) ? `${value}=${value}` : value))
      : values,
    path,
    'Use TARGET_NAME=SOURCE_ENV; only the environment variable name is stored.',
  );

  return Object.fromEntries(
    Object.entries(pairs).map(([target, source]) => [target, { from_env: source }]),
  );
});

export { parseNameValuePairs, parseSecretBindings };
