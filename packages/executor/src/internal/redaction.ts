import {
  isJsonArray,
  isJsonObject,
  isNumber,
  isString,
  readJsonPointer,
  splitJsonPointer,
  type JsonValue,
} from '@attest/contracts';

import type { CutText } from './cut-text.js';

/** Replaces every redacted value in evidence, previews, and shown resources. */
const REDACTED = '[REDACTED]';

/** Normalizes escape digits while preserving case-sensitive credential characters. */
const lowercasePercentEscapes = (value: string): string =>
  value.replace(/%[0-9A-F]{2}/gu, (escape) => escape.toLowerCase());

/**
 * Shorter values can be ordinary words or numbers, such as `1` or `debug`. They are hidden only as
 * whole words and only as written, or a bound `1` would change `31 days` in an agent's answer.
 */
const MINIMUM_SECRET_LENGTH = 8;

/** A header credential: one of the scheme names in use, then one word without spaces. */
const AUTH_SCHEME_VALUE = /^(?:apikey|basic|bearer|digest|token)[ \t]+(\S+)$/iu;

const trimmedLines = (value: string): string[] =>
  value.split(/\r\n|[\r\n]/u).map((line) => line.trim());

/**
 * Lists what to hide for one value bound to a request or process. Agents strip `Bearer ` before
 * they log a token, so the credential behind a scheme name counts too. Only a bound value is
 * split: read as a credential, the ordinary field `token refunded` would hide each `refunded`.
 */
const boundSecretValues = (value: string): string[] => [
  value,
  ...trimmedLines(value)
    .flatMap((line) => AUTH_SCHEME_VALUE.exec(line)?.[1] ?? [])
    .filter((credential) => credential.length >= MINIMUM_SECRET_LENGTH),
];

/**
 * Lists the long values an agent is likely to repeat from one secret. Agents trim the newline an
 * editor adds to a secret file and read files line by line.
 */
const secretParts = (secret: string): string[] => {
  const trimmed = secret.trim();

  return [secret, trimmed, ...trimmedLines(trimmed)].filter(
    (part) => part.length >= MINIMUM_SECRET_LENGTH,
  );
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
  const embedded = embeddedBase64(bytes).filter(({ length }) => length >= MINIMUM_SECRET_LENGTH);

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

type SecretMatcher = {
  /** A private copy, so a caller that later changes its array gets a new matcher. */
  secrets: readonly string[];
  /** Every spelling of the long secrets by its first characters, longest first. */
  spellings: ReadonlyMap<string, readonly string[]>;
  /** Finds the first characters of any long spelling. */
  heads: RegExp | undefined;
  /** Finds a short secret as a whole word. */
  words: RegExp | undefined;
  /** Short secrets, for text that is hidden only when it is the whole secret. */
  short: ReadonlySet<string>;
};

const escapePattern = (text: string): string =>
  text.replace(/[$()*+./?[\\\]^{|}]/gu, String.raw`\$&`);

/** Text can be JSON, where the `n` of an escaped line break is no part of the next word. */
const WORD_START = String.raw`(?:(?<![\p{L}\p{N}_])|(?<=\\[bfnrt])|(?<=\\u[\dA-Fa-f]{4}))`;

const WORD_END = String.raw`(?![\p{L}\p{N}_])`;

const alternatives = (values: Iterable<string>): string => [...values].map(escapePattern).join('|');

/**
 * Builds one matcher for a list of secrets. The pattern holds only the first characters of each
 * spelling, which keeps it small for a long secret file; the rest is compared after a hit.
 */
const compileMatcher = (secrets: readonly string[]): SecretMatcher => {
  const spellings = new Map<string, string[]>();
  const long = new Set(secrets.flatMap(secretParts).flatMap(valueRepresentations));

  for (const spelling of [...long].sort((left, right) => right.length - left.length)) {
    const head = spelling.slice(0, MINIMUM_SECRET_LENGTH);
    spellings.set(head, [...(spellings.get(head) ?? []), spelling]);
  }

  const short = new Set(
    secrets.flatMap((secret) => {
      const word = secret.trim();

      return word.length > 0 && word.length < MINIMUM_SECRET_LENGTH
        ? [word, JSON.stringify(word).slice(1, -1)]
        : [];
    }),
  );

  return {
    secrets: [...secrets],
    spellings,
    heads: spellings.size === 0 ? undefined : new RegExp(alternatives(spellings.keys()), 'g'),
    words:
      short.size === 0
        ? undefined
        : new RegExp(`${WORD_START}(?:${alternatives(short)})${WORD_END}`, 'gu'),
    short,
  };
};

/** One case redacts for its agent, its metrics and its judge cache, each with its own list. */
const MATCHER_CACHE_SIZE = 8;

/** Recently used matchers, newest first. Building one costs more than most redactions. */
const matchers: SecretMatcher[] = [];

/** True when two secret lists hold the same strings in the same order. */
const sameSecrets = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((secret, index) => secret === right[index]);

/**
 * Returns the matcher for `secrets`. The cache compares contents rather than array identity: a
 * caller that pushes a new secret onto a reused array must get a new matcher, or it would leak.
 */
const matcherFor = (secrets: readonly string[]): SecretMatcher => {
  const cached = matchers.findIndex((matcher) => sameSecrets(matcher.secrets, secrets));
  const matcher = matchers[cached] ?? compileMatcher(secrets);

  if (cached !== 0) {
    if (cached > 0) matchers.splice(cached, 1);
    matchers.unshift(matcher);
    matchers.length = Math.min(matchers.length, MATCHER_CACHE_SIZE);
  }

  return matcher;
};

type TextRange = { start: number; end: number };

/** Runs a global pattern so that a match can begin inside the one before it. */
const matchesOf = function* (pattern: RegExp, text: string): Generator<RegExpExecArray> {
  pattern.lastIndex = 0;

  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    // A Unicode pattern moves back from the middle of a surrogate pair, so step over all of it.
    const step = (text.codePointAt(match.index) ?? 0) > 0xffff ? 2 : 1;
    pattern.lastIndex = match.index + step;
    yield match;
  }
};

/**
 * Finds every range of the original text that spells a secret, in order. Two secrets can overlap,
 * so matching goes on inside each hit; replacing the first one alone would leave the other's end.
 * A name never matches a short secret in part.
 */
const secretRanges = (text: string, matcher: SecretMatcher, name = false): TextRange[] => {
  const ranges: TextRange[] = [];

  for (const { 0: head, index } of matcher.heads === undefined
    ? []
    : matchesOf(matcher.heads, text)) {
    const spelling = matcher.spellings.get(head)?.find((entry) => text.startsWith(entry, index));

    if (spelling !== undefined) ranges.push({ start: index, end: index + spelling.length });
  }

  if (name || matcher.words === undefined) return ranges;

  for (const { 0: word, index } of matchesOf(matcher.words, text))
    ranges.push({ start: index, end: index + word.length });

  return ranges.sort((left, right) => left.start - right.start);
};

/** Replaces the ranges with the marker and keeps the text between `from` and `to`. */
const replaceRanges = (
  text: string,
  ranges: readonly TextRange[],
  from: number,
  to: number,
): string => {
  let redacted = '';
  let position = from;

  for (const { start, end } of ranges) {
    if (end <= position || start >= to) continue;

    // A range that begins inside the previous one extends it and gets no second marker.
    if (start >= position || position === from)
      redacted += `${text.slice(position, Math.max(position, start))}${REDACTED}`;
    position = end;
  }

  return `${redacted}${text.slice(position, to)}`;
};

type RedactTextOptions = {
  /**
   * The text is a name, such as an object key or an error code. A short secret is then hidden only
   * as the whole name, so a bound `ok` leaves the key `is-ok` readable.
   */
  name?: boolean;
};

/**
 * Hides runtime secrets in text: as written, JSON escaped, percent or form encoded, and in base64
 * or hex. All matching runs on the original text, so a secret never matches inside a marker.
 */
const redactTransportText = (
  value: string,
  secrets: readonly string[],
  options: RedactTextOptions = {},
): string => {
  if (secrets.length === 0 || value.length === 0) return value;
  const matcher = matcherFor(secrets);

  if (options.name === true && matcher.short.has(value)) return REDACTED;

  return replaceRanges(value, secretRanges(value, matcher, options.name), 0, value.length);
};

/** Measures the longest part of any secret that a cut left at the given edge of the text. */
const partialSecretLength = (
  text: string,
  cut: NonNullable<CutText['cut']>,
  matcher: SecretMatcher,
): number => {
  let longest = 0;

  for (const spelling of [...[...matcher.spellings.values()].flat(), ...matcher.short]) {
    for (let size = Math.min(spelling.length - 1, text.length); size > longest; size -= 1) {
      const partial =
        cut === 'start'
          ? text.startsWith(spelling.slice(-size))
          : text.endsWith(spelling.slice(0, size));

      if (partial) longest = size;
    }
  }

  return longest;
};

/**
 * Redacts an excerpt. A cut can leave part of a secret at the edge, which no whole-value match
 * finds, so that part is dropped as well.
 */
const redactCutText = ({ text, cut }: CutText, secrets: readonly string[]): CutText => {
  if (cut === undefined || secrets.length === 0 || text.length === 0)
    return { text: redactTransportText(text, secrets), cut };

  const matcher = matcherFor(secrets);
  const dropped = partialSecretLength(text, cut, matcher);
  const from = cut === 'start' ? dropped : 0;
  const to = cut === 'end' ? text.length - dropped : text.length;

  return { text: replaceRanges(text, secretRanges(text, matcher), from, to), cut };
};

/** Redacts a name an agent chose, keeping it readable when it only contains a very short secret. */
const redactName = (name: string, secrets: readonly string[]): string =>
  redactTransportText(name, secrets, { name: true });

/**
 * Redacts names that must stay distinct, such as object keys and span ids. Two names that redact
 * to the same text get a counter, so neither entry overwrites the other.
 */
const redactNames = (
  names: readonly string[],
  secrets: readonly string[],
): ReadonlyMap<string, string> => {
  const redacted = new Map(names.map((name) => [name, redactName(name, secrets)]));
  // Unchanged names keep their text, so a counter must never pick one of them.
  const taken = new Set(names.filter((name) => redacted.get(name) === name));

  for (const [name, text] of redacted) {
    if (text === name) continue;
    let unique = text;

    for (let count = 2; taken.has(unique); count += 1) unique = `${text} (${count})`;
    taken.add(unique);
    redacted.set(name, unique);
  }

  return redacted;
};

/** Hides a number that spells a bound value, such as a numeric PIN an agent sent back as JSON. */
const redactNumber = (value: number, secrets: readonly string[]): number | string => {
  const text = String(value);

  return text.length >= MINIMUM_SECRET_LENGTH && secrets.some((secret) => secret.trim() === text)
    ? REDACTED
    : value;
};

/**
 * Replaces secret values in JSON text, numbers and keys but keeps fields that only have a sensitive
 * name. A model must still see `{ "token": "ok" }` to judge it; it never needs a bound credential.
 */
const redactSecretJson = (value: JsonValue, secrets: readonly string[]): JsonValue => {
  if (secrets.length === 0) return value;

  if (isString(value)) return redactTransportText(value, secrets);

  if (isNumber(value)) return redactNumber(value, secrets);

  if (isJsonArray(value)) return value.map((item) => redactSecretJson(item, secrets));

  if (!isJsonObject(value)) return value;
  const names = redactNames(Object.keys(value), secrets);

  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      names.get(key) ?? REDACTED,
      redactSecretJson(item, secrets),
    ]),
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

export {
  REDACTED,
  boundSecretValues,
  redactCutText,
  redactEventEvidence,
  redactName,
  redactNames,
  redactNumber,
  redactSecretJson,
  redactTransportText,
};
