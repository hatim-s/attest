import {
  escapeJsonPointerSegment,
  isJsonArray,
  isJsonObject,
  isString,
  type JsonValue,
} from '@tasdiq/contracts';

import { isImportCredentialName, isSensitiveFieldName } from '../../internal/redaction.js';
import { shellWord } from '../shared/shell-word.js';
import { CurlImportError } from './curl-tokenizer.js';

/** Lowercase names the user chose to keep as literals with `--allow-literal`. */
type AllowedLiterals = ReadonlySet<string>;

const INPUT_PLACEHOLDER = /^\{\{input[^{}]*\}\}$/u;

/** True when the whole text is one input placeholder, so it holds nothing from the saved request. */
const isInputPlaceholder = (text: string): boolean => INPUT_PLACEHOLDER.test(text);

const allowedLiterals = (names: readonly string[] | undefined): AllowedLiterals =>
  new Set((names ?? []).map((name) => name.toLowerCase()));

/** Suggests a variable name for a captured header or query name: `X-Auth-Key` to `X_AUTH_KEY`. */
const environmentNameFor = (name: string): string =>
  name
    .toUpperCase()
    .replace(/[^A-Z0-9]+/gu, '_')
    .replace(/^(?=\d|$)/u, '_');

/** `Bearer x` and `Basic x` are credentials whatever the header is called. */
const AUTHORIZATION_VALUE = /^(?:basic|bearer)\s/iu;

/**
 * Refuses a captured header or query value that looks like a credential and that has no
 * environment mapping. The hint holds the exact flag and never the captured value.
 */
const assertLiteralAllowed = (
  kind: 'header' | 'query',
  name: string,
  value: string,
  allowed: AllowedLiterals,
): void => {
  // Every later load and run refuses these names too, so the import cannot make an exception.
  const alwaysRefused =
    isSensitiveFieldName(name) || (kind === 'header' && AUTHORIZATION_VALUE.test(value));

  if (!alwaysRefused && !isImportCredentialName(name)) return;
  const isAllowed = allowed.has(name.toLowerCase());

  if (isAllowed && !alwaysRefused) return;
  const binding = shellWord(`${name}=${environmentNameFor(name)}`);

  const hints = [
    kind === 'header' && name.toLowerCase() === 'authorization' && /^bearer\s/iu.test(value)
      ? 'Pass --bearer-env NAME to read the token from the environment variable NAME.'
      : `Pass --${kind}-env ${binding} to read the value from that environment variable.`,
  ];

  if (!alwaysRefused)
    hints.push(`If it is not a secret, pass --allow-literal ${shellWord(name)} to keep it.`);
  else if (isAllowed) hints.push(`--allow-literal does not apply to this ${kind}.`);

  throw new CurlImportError(
    `A sensitive cURL ${kind} needs an environment reference.`,
    [`unsafe_${kind}:${kind === 'header' ? name.toLowerCase() : name}`],
    { hint: hints.join(' '), credential: { kind, name, literalAllowed: !alwaysRefused } },
  );
};

/** True when a JSON value holds text or a number that did not come from an input mapping. */
const holdsLiteral = (value: JsonValue): boolean => {
  if (isString(value)) return value.length > 0 && !isInputPlaceholder(value);

  if (isJsonArray(value)) return value.some(holdsLiteral);

  if (isJsonObject(value)) return Object.values(value).some(holdsLiteral);

  // Text is handled above, so only a number is left once null and booleans are excluded.
  return !(value === null || value === true || value === false);
};

/** Where a body field sits. Only a field with a pointer can be filled with `--map-body`. */
type BodyField = { name: string; value: JsonValue; pointer?: string; encoding: 'form' | 'json' };

/**
 * Refuses one body field with a credential-like name. Every later load refuses the names
 * `isSensitiveFieldName` knows, even when a mapping fills them, so the import refuses those whatever
 * they hold. It refuses the other names only while they still hold a captured value.
 */
const assertBodyFieldAllowed = (field: BodyField, allowed: AllowedLiterals): void => {
  const { encoding, name, pointer, value } = field;
  const alwaysRefused = isSensitiveFieldName(name);
  // `key` alone is an ordinary field in a JSON body, where it often means a lookup or sort key.
  const isOrdinaryKey = encoding === 'json' && name.toLowerCase() === 'key';

  if (!alwaysRefused) {
    if (!isImportCredentialName(name) || isOrdinaryKey) return;

    if (allowed.has(name.toLowerCase()) || !holdsLiteral(value)) return;
  }

  const hints = alwaysRefused
    ? [
        'Delete this field and send the credential with --header-env NAME=VARIABLE. Tasdiq accepts no body field with this name.',
      ]
    : [
        'A body field cannot read an environment variable. If it is a secret, delete the field and send the credential with --header-env NAME=VARIABLE.',
        `If it is not a secret, pass --allow-literal ${shellWord(name)} to keep it.`,
      ];

  // `--map-body` splits at the first `=`, so it cannot name a field that holds one.
  if (!alwaysRefused && pointer !== undefined && !pointer.includes('=')) {
    const mapping = shellWord(`${pointer}=${pointer.slice(pointer.lastIndexOf('/'))}`);
    hints.push(`To fill it from the case input, pass --map-body ${mapping}.`);
  }

  throw new CurlImportError(
    'The cURL body contains an unsafe credential field.',
    [`unsafe_body_field:${name.toLowerCase()}`],
    { hint: hints.join(' ') },
  );
};

/** Checks a JSON body after its mappings are applied, so a mapped field is not a literal. */
// BOUNDARY: Imported curl JSON bodies are checked recursively for sensitive field names before they become project resources.
const assertSafeJsonBody = (value: JsonValue, allowed: AllowedLiterals, parent = ''): void => {
  if (isJsonArray(value)) {
    value.forEach((item, index) => assertSafeJsonBody(item, allowed, `${parent}/${String(index)}`));

    return;
  }

  if (!isJsonObject(value)) return;

  for (const [name, item] of Object.entries(value)) {
    const pointer = `${parent}/${escapeJsonPointerSegment(name)}`;
    assertBodyFieldAllowed({ name, value: item, pointer, encoding: 'json' }, allowed);
    assertSafeJsonBody(item, allowed, pointer);
  }
};

export {
  allowedLiterals,
  assertBodyFieldAllowed,
  assertLiteralAllowed,
  assertSafeJsonBody,
  isInputPlaceholder,
  type AllowedLiterals,
};
