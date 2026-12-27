import {
  isJsonArray,
  isJsonObject,
  isString,
  looksLikeToken,
  type JsonValue,
  type SecretReference,
} from '@tasdiq/contracts';
import * as Effect from 'effect/Effect';

import { LocalError, type RequestPointer } from '../../errors/index.js';
import { isSensitiveFieldName } from '../../internal/redaction.js';
import { isLiteralTemplateValue } from '../../internal/template-value.js';

/** Says how to author a secret in a resource file. Header, query and variable checks share it. */
const SECRET_REFERENCE_HINT =
  'Use `{ "from_env": "VARIABLE_NAME" }`; literal secrets are never authored.';

const AUTHORIZATION_VALUE = /^(?:basic|bearer)\s+\S/iu;

/** An option such as `--token-file` says where a credential is and does not hold it. */
const CREDENTIAL_LOCATION = /[-_](?:dir|env|file|path)$/iu;

const namesCredential = (name: string): boolean =>
  isSensitiveFieldName(name) && !CREDENTIAL_LOCATION.test(name);

/**
 * Finds an argument that holds a credential: `Bearer x`, `token=x`, or the value after `--token`.
 * An argument that only contains such a word, like `./credentials/agent.mjs`, is a file or option.
 */
const credentialArgumentPosition = (argv: readonly string[]): number => {
  for (const [index, argument] of argv.entries()) {
    if (AUTHORIZATION_VALUE.test(argument)) return index;
    const assignment = /^(?:--)?([^=]+)=(.+)$/u.exec(argument);

    if (assignment !== null && namesCredential(assignment[1] ?? '')) return index;

    if (!argument.startsWith('-') || !namesCredential(argument.replace(/^-+/u, ''))) continue;

    const next = argv[index + 1];

    if (next !== undefined && !next.startsWith('-')) return index + 1;
  }

  return -1;
};

type ProcessArgv = {
  argv: readonly string[];
  /** Names the owner in the message, such as `Agent`. */
  owner: 'Agent' | 'Hook' | 'Metric';
  path: RequestPointer;
};

/** Refuses a command that carries a credential, because process listings show every argument. */
const assertSafeArgv = Effect.fn('assertSafeArgv')(function* ({ argv, owner, path }: ProcessArgv) {
  const position = credentialArgumentPosition(argv);

  if (position < 0) return;

  return yield* new LocalError(
    'project_invalid',
    `${owner} argv cannot contain credential-like literals.`,
    {
      path: `${path}/${String(position)}`,
      hint:
        owner === 'Hook'
          ? 'Hooks receive no secrets. Let the hook program read this one from a file outside the project.'
          : 'Pass it with `--env NAME=VARIABLE_NAME` and read NAME in your program.',
    },
  );
});

/**
 * Whether a variable must not be saved as plain text, judged by its name or by its value. A pasted
 * token that ends in `=` splits at that sign, so the token can also be in the place of the name.
 */
const holdsCredential = (name: string, value: string): boolean =>
  isSensitiveFieldName(name) ||
  looksLikeToken(name) ||
  AUTHORIZATION_VALUE.test(value) ||
  looksLikeToken(value);

/**
 * Refuses a plain text variable that holds a credential. Plain text is saved in the resource file,
 * printed and never redacted, so it is only for settings such as `LOG_LEVEL`.
 */
const assertSafeEnvironment = Effect.fn('assertSafeEnvironment')(function* (
  environment: Readonly<Record<string, string | SecretReference>> | undefined,
  path: RequestPointer,
) {
  for (const [name, value] of Object.entries(environment ?? {})) {
    if (!isLiteralTemplateValue(value)) continue;

    if (holdsCredential(name, value))
      return yield* new LocalError(
        'project_invalid',
        'Sensitive environment variables must use references.',
        {
          path: `${path}/${name}`,
          hint: `${SECRET_REFERENCE_HINT} On the command line, pass \`--env NAME=VARIABLE_NAME\`.`,
        },
      );
  }
});

/** Finds a literal credential in the values of an authored stdin template. */
const containsCredentialValue = (value: JsonValue | undefined): boolean => {
  if (isString(value)) return AUTHORIZATION_VALUE.test(value) || looksLikeToken(value);

  if (isJsonArray(value)) return value.some(containsCredentialValue);

  return isJsonObject(value) && Object.values(value).some(containsCredentialValue);
};

export {
  SECRET_REFERENCE_HINT,
  assertSafeArgv,
  assertSafeEnvironment,
  containsCredentialValue,
  holdsCredential,
};
