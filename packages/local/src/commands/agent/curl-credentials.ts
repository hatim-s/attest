import { isJsonArray, isJsonObject, isString, type JsonValue } from '@attest/contracts';

import { isImportCredentialName, isSensitiveFieldName } from '../../internal/redaction.js';
import { CurlImportError } from './curl-tokenizer.js';

/** Lowercase names the user chose to keep as literals with `--allow-literal`. */
type AllowedLiterals = ReadonlySet<string>;

const INPUT_PLACEHOLDER = /^\{\{input.*\}\}$/su;

const allowedLiterals = (names: readonly string[] | undefined): AllowedLiterals =>
  new Set((names ?? []).map((name) => name.toLowerCase()));

/** Quotes a flag value for a hint when the shell would split or expand it. */
const flagValue = (value: string): string =>
  /^[\w./~=-]+$/u.test(value) ? value : `'${value.replaceAll("'", String.raw`'\''`)}'`;

/** Suggests a variable name for a captured header or query name: `X-Auth-Key` to `X_AUTH_KEY`. */
const environmentNameFor = (name: string): string =>
  name
    .toUpperCase()
    .replace(/[^A-Z0-9]+/gu, '_')
    .replace(/^(?=\d|$)/u, '_');

/**
 * Refuses a captured header or query value whose name looks like a credential and that has no
 * environment mapping. The hint holds the exact flag and never the captured value.
 */
const assertLiteralAllowed = (
  kind: 'header' | 'query',
  name: string,
  allowed: AllowedLiterals,
): void => {
  if (!isImportCredentialName(name)) return;
  const isAllowed = allowed.has(name.toLowerCase());
  // Every later load and run refuses these names too, so the import cannot make an exception.
  const alwaysRefused = isSensitiveFieldName(name);

  if (isAllowed && !alwaysRefused) return;
  const binding = flagValue(`${name}=${environmentNameFor(name)}`);
  const hints = [`Pass --${kind}-env ${binding} to read the value from that environment variable.`];

  if (!alwaysRefused)
    hints.push(`If it is not a secret, pass --allow-literal ${flagValue(name)} to keep it.`);
  else if (isAllowed) hints.push('--allow-literal does not apply to this name.');

  throw new CurlImportError(
    `A sensitive cURL ${kind} needs an environment reference.`,
    [`unsafe_${kind}:${kind === 'header' ? name.toLowerCase() : name}`],
    hints.join(' '),
  );
};

/** True when a JSON value holds text or a number that did not come from an input mapping. */
const holdsLiteral = (value: JsonValue): boolean => {
  if (isString(value)) return value.length > 0 && !INPUT_PLACEHOLDER.test(value);

  if (isJsonArray(value)) return value.some(holdsLiteral);

  if (isJsonObject(value)) return Object.values(value).some(holdsLiteral);

  // Text is handled above, so only a number is left once null and booleans are excluded.
  return !(value === null || value === true || value === false);
};

/**
 * Refuses one body field that still holds a captured value under a credential-like name. `pointer`
 * is the field's `--map-body` target, or undefined when the body does not support mappings.
 */
const assertBodyFieldAllowed = (
  name: string,
  value: JsonValue,
  pointer: string | undefined,
  allowed: AllowedLiterals,
): void => {
  if (!isImportCredentialName(name) || allowed.has(name.toLowerCase()) || !holdsLiteral(value))
    return;

  const hints = [
    'A body field cannot read an environment variable. If it is a secret, send it in a header with --header-env.',
    `If it is not a secret, pass --allow-literal ${flagValue(name)} to keep it.`,
  ];

  if (pointer !== undefined) {
    const mapping = flagValue(`${pointer}=${pointer.slice(pointer.lastIndexOf('/'))}`);
    hints.push(`To fill it from the case input, pass --map-body ${mapping}.`);
  }

  throw new CurlImportError(
    'The cURL body contains an unsafe credential field.',
    [`unsafe_body_field:${name.toLowerCase()}`],
    hints.join(' '),
  );
};

/** Checks a JSON body after its mappings are applied, so a mapped field is not a literal. */
const assertNoLiteralBodyCredentials = (
  value: JsonValue,
  allowed: AllowedLiterals,
  pointer = '',
): void => {
  if (isJsonArray(value)) {
    value.forEach((item, index) =>
      assertNoLiteralBodyCredentials(item, allowed, `${pointer}/${String(index)}`),
    );

    return;
  }

  if (!isJsonObject(value)) return;

  for (const [name, item] of Object.entries(value)) {
    const itemPointer = `${pointer}/${name.replaceAll('~', '~0').replaceAll('/', '~1')}`;
    assertBodyFieldAllowed(name, item, itemPointer, allowed);
    assertNoLiteralBodyCredentials(item, allowed, itemPointer);
  }
};

export {
  allowedLiterals,
  assertBodyFieldAllowed,
  assertLiteralAllowed,
  assertNoLiteralBodyCredentials,
  type AllowedLiterals,
};
