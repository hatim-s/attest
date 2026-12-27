import * as Effect from 'effect/Effect';

import { environmentNameSchema, parseWithSchema } from '@tasdiq/contracts';

import { LocalError, type CallerPath } from '../../errors/index.js';
import { holdsCredential } from './process-credentials.js';

const isEnvironmentName = (value: string): boolean =>
  parseWithSchema(environmentNameSchema, value).ok;

/** Names one value of a repeatable flag by its position, never by its text. */
const flagPosition = (path: string, index: number, values: readonly string[]): string =>
  values.length === 1 ? path : `${path} number ${String(index + 1)}`;

type PairFormat = {
  path: CallerPath;
  /** What a user types after the flag, such as `NAME=VARIABLE_NAME`. */
  expected: string;
  /** Keeps an empty value and the spaces around one, which a setting may need. */
  verbatim?: boolean;
};

/** Parses repeatable `NAME=VALUE` flags into pairs, in the order they were passed. */
const parsePairs = Effect.fn('parsePairs')(function* (
  values: readonly string[],
  { path, expected, verbatim = false }: PairFormat,
) {
  const pairs: { name: string; content: string }[] = [];

  for (const [index, value] of values.entries()) {
    const separator = value.indexOf('=');
    const name = value.slice(0, separator).trim();
    const text = value.slice(separator + 1);
    const content = verbatim ? text : text.trim();

    if (separator <= 0 || name.length === 0 || (content.length === 0 && !verbatim)) {
      // The rejected text can be a pasted secret, so the message never repeats it.
      return yield* new LocalError(
        'cli_usage',
        `Could not read ${flagPosition(path, index, values)}.`,
        { path, hint: `Use ${path} ${expected}.` },
      );
    }

    pairs.push({ name, content });
  }

  return pairs;
});

/** Parses repeatable `NAME=VALUE` flags into a record; a repeated name keeps the last value. */
const parseNameValuePairs = (values: readonly string[], format: PairFormat) =>
  Effect.map(parsePairs(values, format), (pairs) =>
    Object.fromEntries(pairs.map(({ name, content }) => [name, content])),
  );

type SecretBindingFormat = {
  path: CallerPath;
  /** Reads a bare `NAME` as `NAME=NAME`, as Docker does. Only fits a target that is a variable. */
  allowBareName?: boolean;
};

/**
 * Parses repeatable `NAME=VARIABLE_NAME` flags into environment secret references. Only the
 * environment variable name is stored; the secret value is read at invocation time. A source that
 * is no variable name is probably the secret itself, so it is refused without being repeated.
 */
const parseSecretBindings = Effect.fn('parseSecretBindings')(function* (
  values: readonly string[],
  { path, allowBareName = false }: SecretBindingFormat,
) {
  const bindings = allowBareName
    ? values.map((value) => (isEnvironmentName(value) ? `${value}=${value}` : value))
    : values;

  const pairs = yield* parsePairs(bindings, {
    path,
    expected: 'NAME=VARIABLE_NAME, where VARIABLE_NAME is an environment variable that is set',
  });

  const refused = pairs.findIndex(({ content }) => !isEnvironmentName(content));

  if (refused >= 0)
    return yield* new LocalError(
      'cli_usage',
      `${flagPosition(path, refused, values)} needs the NAME of an environment variable, not its value.`,
      { path, hint: `Set the variable, then pass ${path} NAME=VARIABLE_NAME.` },
    );

  return Object.fromEntries(pairs.map(({ name, content }) => [name, { from_env: content }]));
});

type ProcessEnvironmentFlags = {
  env?: readonly string[] | undefined;
  envLiteral?: readonly string[] | undefined;
};

/**
 * Builds the variables of a process from `--env` references and `--env-literal` settings, or
 * undefined when neither was passed. It refuses a setting that is a secret here, because the later
 * check of the whole resource no longer knows which flag the setting came from.
 */
const parseProcessEnvironment = Effect.fn('parseProcessEnvironment')(function* ({
  env = [],
  envLiteral = [],
}: ProcessEnvironmentFlags) {
  if (env.length + envLiteral.length === 0) return undefined;
  const references = yield* parseSecretBindings(env, { path: '--env', allowBareName: true });

  const literals = yield* parseNameValuePairs(envLiteral, {
    path: '--env-literal',
    expected: 'NAME=VALUE',
    verbatim: true,
  });

  const repeated = Object.keys(literals).find((name) => Object.hasOwn(references, name));

  if (repeated !== undefined)
    return yield* new LocalError(
      'cli_usage',
      `${repeated} is set by both --env and --env-literal.`,
      { path: '--env-literal', hint: 'Pass each variable once.' },
    );

  const secret = Object.entries(literals).find(([name, value]) => holdsCredential(name, value));

  if (secret !== undefined) {
    const [name] = secret;
    // A pasted secret can hold a `=`, so the text before it is not always a name.
    const variable = isEnvironmentName(name) ? name : undefined;

    return yield* new LocalError(
      'cli_usage',
      `--env-literal saves plain text, and ${variable ?? 'this value'} looks like a secret.`,
      {
        path: '--env-literal',
        hint: `Set the variable in your shell, then pass \`--env ${variable ?? 'NAME'}\`. Tasdiq saves only its name.`,
      },
    );
  }

  return { ...literals, ...references };
});

export { parseNameValuePairs, parseProcessEnvironment, parseSecretBindings };
