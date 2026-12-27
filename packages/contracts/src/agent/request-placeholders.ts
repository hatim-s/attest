import { splitJsonPointer, toJsonPointer } from '../schema/json-pointer.js';
import { isJsonObject, isJsonArray, isString, type JsonValue } from '../project/shared.js';

/** Request placeholders accept an optional RFC 6901 pointer after the document name. */
const REQUEST_PLACEHOLDER_SOURCE = String.raw`\{\{(?<root>input|request)(?<pointer>(?:/(?:(?!\}\})[^~/]|~[01])*)*)\}\}`;

type RequestPlaceholder = { slot: string; root: string; pointer: string; index: number };

/** Finds supported slots in order, retaining their source positions for interpolation. */
const requestPlaceholders = (template: string): RequestPlaceholder[] => {
  const slots: RequestPlaceholder[] = [];

  for (const match of template.matchAll(new RegExp(REQUEST_PLACEHOLDER_SOURCE, 'gu'))) {
    const { root, pointer } = match.groups ?? {};

    if (root !== undefined && pointer !== undefined && match.index !== undefined)
      slots.push({ slot: match[0], root, pointer, index: match.index });
  }

  return slots;
};

/** Recognizes unsupported or incomplete placeholders without exposing their text. */
const hasUnknownRequestPlaceholder = (template: string): boolean =>
  template.replaceAll(new RegExp(REQUEST_PLACEHOLDER_SOURCE, 'gu'), '').includes('{{');

/** Identifies unsupported CLI placeholders without accepting the full native request slot. */
const unsupportedInputPlaceholder = (value: JsonValue | undefined): string | undefined => {
  if (isString(value)) {
    const request = requestPlaceholders(value).find(({ root }) => root !== 'input');

    if (request !== undefined) return request.slot;
    const unmatched = value.replaceAll(new RegExp(REQUEST_PLACEHOLDER_SOURCE, 'gu'), '');

    return (
      unmatched.match(/\{\{[^}\r\n]*(?:\}\}|$)/u)?.[0]?.slice(0, 120) ??
      (unmatched.includes('{{') ? '{{' : undefined)
    );
  }

  const entries = isJsonArray(value) ? value : isJsonObject(value) ? Object.values(value) : [];

  for (const entry of entries) {
    const unsupported = unsupportedInputPlaceholder(entry);

    if (unsupported !== undefined) return unsupported;
  }
};

/**
 * Lists the pointers into the case input that a template value reads. The empty pointer is the
 * whole input. `{{request}}` carries the whole input too, and `{{request/input/id}}` one field.
 */
const caseInputPointers = (value: JsonValue | undefined): string[] => {
  if (isString(value))
    return requestPlaceholders(value).flatMap(({ root, pointer }) => {
      if (root === 'input') return [pointer];
      const [field, ...rest] = splitJsonPointer(pointer);

      return field === undefined || field === 'input' ? [toJsonPointer(rest)] : [];
    });

  if (isJsonArray(value)) return value.flatMap(caseInputPointers);

  return isJsonObject(value) ? Object.values(value).flatMap(caseInputPointers) : [];
};

/** Checks whether any template value carries case input. */
const mapsInput = (value: JsonValue | undefined): boolean => caseInputPointers(value).length > 0;

export {
  caseInputPointers,
  requestPlaceholders,
  hasUnknownRequestPlaceholder,
  type RequestPlaceholder,
  unsupportedInputPlaceholder,
  mapsInput,
};
