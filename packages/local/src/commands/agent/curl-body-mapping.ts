import {
  escapeJsonPointerSegment,
  isJsonArray,
  parseJsonPointer,
  isJsonObject,
  type JsonValue,
} from '@attest/contracts';

import { assertBodyFieldAllowed, type AllowedLiterals } from './curl-credentials.js';
import { CurlImportError } from './curl-tokenizer.js';

type CurlPlaceholderMapping = { inputPointer: string; targetPointer: string };

/** Most body fields a hint names. */
const LISTED_FIELD_LIMIT = 10;

const listBodyFields = (names: readonly string[]): string =>
  names.length === 0
    ? 'The body in the cURL file has no named fields.'
    : `Its fields are ${names
        .slice(0, LISTED_FIELD_LIMIT)
        .map((name) => `/${escapeJsonPointerSegment(name)}`)
        .join(', ')}${names.length > LISTED_FIELD_LIMIT ? ' and others' : ''}.`;

/** Replaces one existing JSON target with a typed input placeholder and never creates guessed paths. */
// BOUNDARY: CLI placeholder mappings address imported curl JSON; validate pointer syntax and own-container paths before writing.
const applyPlaceholder = (body: JsonValue, mapping: CurlPlaceholderMapping): JsonValue => {
  const tokens = parseJsonPointer(mapping.targetPointer);

  if (tokens === undefined || tokens.length === 0) {
    throw new CurlImportError('A cURL body mapping target is invalid.', ['invalid_target_pointer']);
  }

  if (parseJsonPointer(mapping.inputPointer) === undefined) {
    throw new CurlImportError('A cURL input mapping pointer is invalid.', [
      'invalid_input_pointer',
    ]);
  }

  const replace = (value: JsonValue, depth: number): JsonValue => {
    if (depth === tokens.length) return `{{input${mapping.inputPointer}}}`;
    const token = tokens[depth]!;

    if (isJsonArray(value) && /^(?:0|[1-9]\d*)$/u.test(token) && Number(token) < value.length) {
      return value.map((entry, index) =>
        index === Number(token) ? replace(entry, depth + 1) : entry,
      );
    }

    if (isJsonObject(value) && Object.hasOwn(value, token)) {
      return { ...value, [token]: replace(value[token]!, depth + 1) };
    }

    throw new CurlImportError(
      `The request body has no field ${mapping.targetPointer}.`,
      ['missing_target_pointer'],
      { hint: listBodyFields(Object.keys(isJsonObject(body) ? body : {})) },
    );
  };

  return replace(body, 0);
};

/** Applies pointer-shaped mappings to unique form fields while preserving form wire encoding. */
const mapFormBody = (
  body: string,
  mappings: readonly CurlPlaceholderMapping[],
  allowed: AllowedLiterals,
): string => {
  const form = new URLSearchParams(body);

  for (const mapping of mappings) {
    const tokens = parseJsonPointer(mapping.targetPointer) ?? [];

    if (tokens.length !== 1 || !form.has(tokens[0]!) || form.getAll(tokens[0]!).length !== 1) {
      throw new CurlImportError(
        `The form body does not have the field ${mapping.targetPointer} exactly once.`,
        ['invalid_form_target'],
        { hint: listBodyFields([...new Set(form.keys())]) },
      );
    }

    form.set(tokens[0]!, `{{input${mapping.inputPointer}}}`);
  }

  for (const [name, value] of form) {
    const pointer = `/${escapeJsonPointerSegment(name)}`;
    assertBodyFieldAllowed({ name, value, pointer, encoding: 'form' }, allowed);
  }

  if (mappings.length === 0) return body;

  return mappings.reduce((serialized, mapping) => {
    const placeholder = `{{input${mapping.inputPointer}}}`;

    // Form encoding escapes more than encodeURIComponent, such as the `~` of a JSON Pointer.
    const encoded = new URLSearchParams([['', placeholder]]).toString().slice(1);

    return serialized.replaceAll(encoded, placeholder);
  }, form.toString());
};

export { applyPlaceholder, mapFormBody, type CurlPlaceholderMapping };
