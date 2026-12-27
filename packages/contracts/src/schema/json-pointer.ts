import * as Predicate from 'effect/Predicate';

import { isJsonValue, type JsonValue } from '../project/shared.js';

type PointerResolution<Value> = { found: true; value: Value } | { found: false };

type ArrayLookup = 'bounded' | 'property';

/** RFC 6901 has only positions from the start. Tasdiq also counts back from the end, as `-1`. */
const ARRAY_INDEX = /^(?:0|-?[1-9][0-9]*)$/u;

/** Escapes one RFC 6901 reference token. */
const escapeJsonPointerSegment = (segment: PropertyKey): string =>
  String(segment).replaceAll('~', '~0').replaceAll('/', '~1');

/** Joins RFC 6901 reference tokens. An empty path addresses the entire document. */
const toJsonPointer = (path: readonly PropertyKey[]): string =>
  path.map((segment) => `/${escapeJsonPointerSegment(segment)}`).join('');

/** Decodes an authored pointer whose syntax was checked by its owner. */
const splitJsonPointer = (pointer: string): string[] =>
  pointer === ''
    ? []
    : pointer
        .slice(1)
        .split('/')
        .map((token) => token.replaceAll('~1', '/').replaceAll('~0', '~'));

/** Checks raw pointer syntax before decoding its tokens. */
const parseJsonPointer = (pointer: string): string[] | undefined =>
  pointer === '' || (pointer.startsWith('/') && !/~(?:[^01]|$)/u.test(pointer))
    ? splitJsonPointer(pointer)
    : undefined;

/**
 * Walks decoded tokens and distinguishes a missing match from an undefined value. Bounded
 * lookup preserves that distinction for import array slots. Property lookup preserves the
 * indexed read used by the HTTP extractors.
 */
function resolvePointerSegments(
  document: JsonValue,
  segments: readonly string[],
  arrayLookup: 'bounded',
): PointerResolution<JsonValue>;

/** Traverses unchecked data without promising that the selected value is JSON. */
/** Array indexing may read an absent slot even on a decoded document. */
function resolvePointerSegments(
  document: JsonValue,
  segments: readonly string[],
  arrayLookup: 'property',
): PointerResolution<JsonValue | undefined>;

// BOUNDARY: Callers validate the selected value after traversal.
function resolvePointerSegments(
  document: unknown,
  segments: readonly string[],
  arrayLookup: ArrayLookup,
): PointerResolution<unknown>;

// BOUNDARY: Traversal checks containers and own object fields and returns the untyped leaf.
function resolvePointerSegments(
  document: unknown,
  segments: readonly string[],
  arrayLookup: ArrayLookup,
): PointerResolution<unknown> {
  let current = document;

  for (const token of segments) {
    if (Array.isArray(current)) {
      if (!ARRAY_INDEX.test(token)) return { found: false };

      const position = Number(token);
      const index = position < 0 ? current.length + position : position;

      if (index < 0 || (arrayLookup === 'bounded' && index >= current.length))
        return { found: false };

      current = current[index];
    } else {
      if (!Predicate.isObject(current) || !Object.hasOwn(current, token)) return { found: false };

      current = current[token];
    }
  }

  return { found: true, value: current };
}

/** Resolves a pointer into typed JSON, distinguishing missing entries from present slots. */
const resolveJsonPointer = (document: JsonValue, pointer: string): PointerResolution<JsonValue> =>
  pointer === '' || pointer.startsWith('/')
    ? resolvePointerSegments(document, splitJsonPointer(pointer), 'bounded')
    : { found: false };

/** Reads an optional, authored pointer from a decoded transport document. */
const readJsonPointer = (
  document: JsonValue,
  pointer: string | undefined,
): JsonValue | undefined => {
  if (pointer === undefined || (pointer !== '' && !pointer.startsWith('/'))) return undefined;

  const match = resolvePointerSegments(document, splitJsonPointer(pointer), 'property');

  return match.found ? match.value : undefined;
};

/** Reads a strictly parsed pointer and validates the selected JSON value. */
// BOUNDARY: The selected value must pass the contracts JSON guard before leaving the parser.
const readUntrustedJsonPointer = (document: unknown, pointer: string): JsonValue | undefined => {
  const segments = parseJsonPointer(pointer);

  if (segments === undefined) return undefined;

  const match = resolvePointerSegments(document, segments, 'property');

  return match.found && isJsonValue(match.value) ? match.value : undefined;
};

export {
  escapeJsonPointerSegment,
  parseJsonPointer,
  readJsonPointer,
  readUntrustedJsonPointer,
  resolveJsonPointer,
  splitJsonPointer,
  toJsonPointer,
};
