import {
  isJsonArray,
  readJsonPointer,
  splitJsonPointer,
  isJsonObject,
  type JsonValue,
} from '@attest/contracts';

const REDACTED = '[REDACTED]';

/** Normalizes escape digits while preserving case-sensitive credential characters. */
const lowercasePercentEscapes = (value: string): string =>
  value.replace(/%[0-9A-F]{2}/gu, (escape) => escape.toLowerCase());

/**
 * Partial matches shorter than this stay visible. Hiding a 3-letter line of a secret file would
 * also blank ordinary words. The whole secret is hidden at any length.
 */
const MINIMUM_PARTIAL_LENGTH = 8;

/** `Bearer <token>`: one auth scheme word, then a single credential without spaces. */
const AUTH_SCHEME_VALUE = /^[A-Za-z][A-Za-z0-9._-]*[ \t]+(\S+)$/u;

/**
 * Lists the values an agent is likely to repeat from one bound secret. Agents trim the newline an
 * editor adds to a secret file, read files line by line, and strip `Bearer ` before they log a
 * token, so each of those parts identifies the credential as well as the whole value does.
 */
const secretParts = (secret: string): string[] => {
  const trimmed = secret.trim();
  const lines = trimmed.split(/\r\n|[\r\n]/u).map((line) => line.trim());
  const credentials = lines.flatMap((line) => AUTH_SCHEME_VALUE.exec(line)?.[1] ?? []);

  return [
    secret,
    ...[trimmed, ...lines, ...credentials].filter((part) => part.length >= MINIMUM_PARTIAL_LENGTH),
  ];
};

/**
 * Lists the base64 text a value produces at each byte offset of a longer payload, such as
 * `base64("user:<secret>")`. Base64 maps 3 bytes to 4 characters, so the encoding depends only on
 * the offset modulo 3. Characters that mix in bits of a neighbouring byte are left out, because
 * the neighbours are unknown.
 */
const embeddedBase64 = (bytes: Buffer): string[] =>
  [0, 1, 2].map((offset) => {
    const encoded = Buffer.concat([Buffer.alloc(offset), bytes]).toString('base64');
    const firstOwnCharacter = Math.ceil((offset * 8) / 6);
    const ownCharactersEnd = Math.floor(((offset + bytes.length) * 8) / 6);

    return encoded.slice(firstOwnCharacter, ownCharactersEnd);
  });

/** Converts a base64 slice without padding to the URL-safe alphabet. */
const toBase64Url = (value: string): string => value.replaceAll('+', '-').replaceAll('/', '_');

/** Enumerates common transport encodings so reflected credentials cannot evade evidence redaction. */
const valueRepresentations = (value: string): string[] => {
  const jsonEscaped = JSON.stringify(value).slice(1, -1);
  const percentEncoded = encodeURIComponent(value);
  const formEncoded = new URLSearchParams({ value }).toString().slice('value='.length);
  const bytes = Buffer.from(value, 'utf8');
  const embedded = embeddedBase64(bytes).filter(({ length }) => length >= MINIMUM_PARTIAL_LENGTH);

  return [
    value,
    jsonEscaped,
    percentEncoded,
    lowercasePercentEscapes(percentEncoded),
    formEncoded,
    lowercasePercentEscapes(formEncoded),
    bytes.toString('base64'),
    bytes.toString('base64url'),
    ...embedded,
    ...embedded.map(toBase64Url),
    bytes.toString('hex'),
  ].filter((representation) => representation.length > 0);
};

/**
 * Expands runtime secrets into every representation `redactTransportText` replaces, deduplicated
 * and ordered longest first. Building this list is the expensive part of redaction, so callers
 * that redact many strings with one secret list should compile it once.
 */
const compileSecretReplacements = (secrets: readonly string[]): readonly string[] =>
  [...new Set(secrets.flatMap(secretParts).flatMap(valueRepresentations))]
    // Replace longer credentials first so a shared prefix cannot expose their remaining bytes.
    .sort((left, right) => right.length - left.length);

/** The last compiled list and a private copy of the secrets it was built from. */
let lastCompiled: { secrets: readonly string[]; replacements: readonly string[] } | undefined;

/** True when two secret lists hold the same strings in the same order. */
const sameSecrets = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((secret, index) => secret === right[index]);

/**
 * Returns the compiled replacements for `secrets`, reusing the previous result when the list
 * holds the same values. The cache compares contents against its own copy rather than array
 * identity: a caller that pushes a new secret onto a reused array must get a fresh list, or the
 * new secret would leak.
 */
const cachedSecretReplacements = (secrets: readonly string[]): readonly string[] => {
  if (lastCompiled !== undefined && sameSecrets(lastCompiled.secrets, secrets))
    return lastCompiled.replacements;

  const replacements = compileSecretReplacements(secrets);
  lastCompiled = { secrets: [...secrets], replacements };

  return replacements;
};

type RedactTextOptions = {
  /**
   * The text is a name, such as an object key or an error code. A short secret is then hidden only
   * as the whole name, or a field value of `ok` would turn the key `token` into `t[REDACTED]en`.
   */
  name?: boolean;
};

/**
 * Redacts literal, escaped, percent/form encoded, and common byte encodings of runtime secrets.
 */
const redactTransportText = (
  value: string,
  secrets: readonly string[],
  options: RedactTextOptions = {},
): string => {
  if (secrets.length === 0 || value.length === 0) return value;
  const replacements = cachedSecretReplacements(secrets);
  let redacted = value;

  for (const secret of replacements) {
    // Most evidence strings are shorter than most representations, so this skips nearly all work.
    if (secret.length > redacted.length) continue;

    if (options.name === true && secret.length < MINIMUM_PARTIAL_LENGTH && secret !== redacted)
      continue;
    redacted = redacted.replaceAll(secret, REDACTED);
  }

  return redacted;
};

/** Copies the path to an existing redaction target without mutating decoded JSON. */
const replaceEvidenceValue = (value: JsonValue, tokens: readonly string[]): JsonValue => {
  const [head, ...tail] = tokens;

  if (head === undefined) return REDACTED;

  if (isJsonArray(value))
    return value.map((item, index) =>
      String(index) === head ? replaceEvidenceValue(item, tail) : item,
    );

  if (isJsonObject(value))
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        key === head ? replaceEvidenceValue(item, tail) : item,
      ]),
    );

  return value;
};

/** Replaces the values that authored pointers reach in one event, then redacts runtime secrets. */
const redactEventEvidence = (
  value: JsonValue,
  pointers: readonly string[],
  secrets: readonly string[],
): string => {
  let redacted = value;

  for (const pointer of pointers) {
    const leaf = splitJsonPointer(pointer).pop();

    // The root pointer names the whole event, so the entire evidence entry becomes the marker.
    if (leaf === undefined) return REDACTED;

    // Only a value the pointer already reaches is replaced, so redaction never adds keys.
    if (readJsonPointer(redacted, pointer) === undefined) continue;
    redacted = replaceEvidenceValue(redacted, splitJsonPointer(pointer));
  }

  return redactTransportText(JSON.stringify(redacted), secrets);
};

export { redactEventEvidence, redactTransportText };
