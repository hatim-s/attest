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

/** Enumerates common transport encodings so reflected credentials cannot evade evidence redaction. */
const secretRepresentations = (secret: string): string[] => {
  if (secret.length === 0) return [];
  const jsonEscaped = JSON.stringify(secret).slice(1, -1);
  const percentEncoded = encodeURIComponent(secret);
  const formEncoded = new URLSearchParams({ value: secret }).toString().slice('value='.length);
  const bytes = Buffer.from(secret, 'utf8');

  return [
    secret,
    jsonEscaped,
    percentEncoded,
    lowercasePercentEscapes(percentEncoded),
    formEncoded,
    lowercasePercentEscapes(formEncoded),
    bytes.toString('base64'),
    bytes.toString('base64url'),
    bytes.toString('hex'),
  ]
    .filter((value) => value.length > 0)
    .sort((left, right) => right.length - left.length);
};

/**
 * Expands runtime secrets into every representation `redactTransportText` replaces, deduplicated
 * and ordered longest first. Building this list is the expensive part of redaction, so callers
 * that redact many strings with one secret list should compile it once.
 */
const compileSecretReplacements = (secrets: readonly string[]): readonly string[] =>
  [...new Set(secrets.flatMap(secretRepresentations))]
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

/** Redacts literal, escaped, percent/form encoded, and common byte encodings of runtime secrets. */
const redactTransportText = (value: string, secrets: readonly string[]): string => {
  if (secrets.length === 0) return value;

  return cachedSecretReplacements(secrets).reduce(
    (redacted, secret) => redacted.replaceAll(secret, REDACTED),
    value,
  );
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
