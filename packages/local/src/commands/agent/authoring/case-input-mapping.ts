import {
  isJsonArray,
  isJsonObject,
  isString,
  type AgentResource,
  type JsonValue,
} from '@attest/contracts';

const INPUT_PLACEHOLDER = /\{\{(?:input(?:\/[^}]+)?|request(?:\/input(?:\/[^}]+)?)?)\}\}/u;

const mapsInput = (value: JsonValue | undefined): boolean => {
  if (isString(value)) return INPUT_PLACEHOLDER.test(value);

  if (isJsonArray(value)) return value.some(mapsInput);

  if (isJsonObject(value)) return Object.values(value).some(mapsInput);

  return false;
};

/** Warns when a mapped request sends the same input-independent data for every case. */
const caseInputMappingWarning = (transport: AgentResource['transport']): string | undefined => {
  if (transport.kind === 'http' && transport.response_mode === 'attest_envelope') return undefined;

  const template =
    transport.kind === 'polling'
      ? transport.submit
      : transport.kind === 'background_cli'
        ? transport.invoke
        : transport.kind === 'http' || transport.kind === 'stream'
          ? transport.request
          : undefined;

  if (template === undefined) return undefined;

  if (
    mapsInput(template.url) ||
    mapsInput(template.body) ||
    Object.values(template.headers ?? {}).some((value) => isString(value) && mapsInput(value)) ||
    Object.values(template.query ?? {}).some((value) => isString(value) && mapsInput(value))
  )
    return undefined;

  return 'No request field is mapped to the case input. Check the body, headers, query, or URL template.';
};

export { caseInputMappingWarning };
