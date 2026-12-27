import {
  isBoolean,
  isJsonArray,
  isJsonObject,
  isNumber,
  isString,
  readJsonPointer,
  requestPlaceholders,
  type AgentRequest,
  type JsonValue,
  type RequestPlaceholder,
} from '@attest/contracts';

import { AgentInvocationError } from '../errors.js';
import { parseJson } from './json-value.js';

/** Resolves one authored slot without inspecting the value when reporting a missing mapping. */
const placeholderValue = (
  request: AgentRequest | undefined,
  { slot, root, pointer }: RequestPlaceholder,
): JsonValue => {
  if (request === undefined)
    throw new AgentInvocationError('invalid_envelope', `${slot} cannot be used outside a case.`);

  // The JSON form includes any request extensions the agent receives.
  const value = readJsonPointer(
    root === 'input' ? request.input : parseJson(JSON.stringify(request)),
    pointer,
  );

  if (value === undefined) {
    const document = root === 'input' ? 'the case input' : 'the case request';
    throw new AgentInvocationError('invalid_envelope', `${slot} found nothing in ${document}.`);
  }

  return value;
};

/** Interpolates scalar slots into text and optionally encodes them for a URL. */
const interpolateRequestText = (
  template: string,
  request: AgentRequest | undefined,
  encode: boolean,
  allowStructured = false,
): string => {
  let result = '';
  let cursor = 0;

  for (const placeholder of requestPlaceholders(template)) {
    const value = placeholderValue(request, placeholder);

    if (!allowStructured && !isString(value) && !isNumber(value) && !isBoolean(value))
      throw new AgentInvocationError(
        'invalid_envelope',
        `${placeholder.slot} must resolve to a JSON string, number, or boolean when interpolated in text.`,
      );

    const text = isString(value) ? value : JSON.stringify(value);
    result +=
      template.slice(cursor, placeholder.index) + (encode ? encodeURIComponent(text) : text);
    cursor = placeholder.index + placeholder.slot.length;
  }

  return result + template.slice(cursor);
};

/** Materializes JSON values while preserving the types returned by exact placeholders. */
const mapRequestBody = (
  value: JsonValue,
  request: AgentRequest | undefined,
  requestId?: string,
  allowStructured = false,
): JsonValue => {
  if (requestId !== undefined && value === '{{request_id}}') return requestId;

  if (isString(value)) {
    const [first] = requestPlaceholders(value);

    return first?.slot === value
      ? placeholderValue(request, first)
      : interpolateRequestText(value, request, false, allowStructured);
  }

  if (isJsonArray(value))
    return value.map((entry) => mapRequestBody(entry, request, requestId, allowStructured));

  if (isJsonObject(value))
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        mapRequestBody(entry, request, requestId, allowStructured),
      ]),
    );

  return value;
};

export { interpolateRequestText, mapRequestBody };
