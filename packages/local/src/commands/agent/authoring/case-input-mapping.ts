import {
  caseInputPointers,
  isJsonArray,
  isJsonObject,
  isString,
  resolveJsonPointer,
  splitJsonPointer,
  toJsonPointer,
  type AgentResource,
  type JsonValue,
} from '@attest/contracts';

import { shellWord } from '../../shared/shell-word.js';

type Transport = AgentResource['transport'];

/** The request a mapped transport sends for each case. Absent when Attest sends its own envelope. */
const mappedRequest = (transport: Transport) => {
  switch (transport.kind) {
    case 'polling':
      return transport.submit;
    case 'background_cli':
      return transport.invoke;
    case 'stream':
      return transport.request;
    case 'http':
      return transport.response_mode === 'attest_envelope' ? undefined : transport.request;
    default:
      return undefined;
  }
};

/** Lists the pointers into the case input that an agent's command or request reads. */
const mappedInputPointers = (transport: Transport): string[] => {
  if (transport.kind === 'mapped_cli')
    return caseInputPointers([...transport.argv, transport.stdin ?? null]);

  if (transport.kind === 'websocket') return caseInputPointers(transport.request_template);

  // The trigger can read the case input, but without a body it still sends Attest's own envelope.
  const request = transport.kind === 'callback' ? transport.trigger : mappedRequest(transport);

  if (request === undefined) return [];

  // A header or query value that is not text names an environment variable.
  const texts = [request.headers, request.query].flatMap((values) =>
    Object.values(values ?? {}).filter(isString),
  );

  return caseInputPointers([request.url, request.body ?? null, ...texts]);
};

/** Builds the smallest input in which each path leads to a value. */
const exampleAt = (paths: readonly (readonly string[])[]): JsonValue => {
  const byField = new Map<string, (readonly string[])[]>();

  for (const [field, ...rest] of paths) {
    if (field !== undefined) byField.set(field, [...(byField.get(field) ?? []), rest]);
  }

  if (byField.size === 0) return 'hello';
  const fields = new Map([...byField].map(([field, rest]) => [field, exampleAt(rest)]));

  const fromEnd = [...fields.keys()].filter((name) => name.startsWith('-')).length;

  // Fields named 0, 1 and so on are the items of a list, and -1 is its last item.
  const items = Array.from(fields, (_, index) =>
    fields.get(String(index < fields.size - fromEnd ? index : index - fields.size)),
  );

  return items.every((item) => item !== undefined) ? items : Object.fromEntries(fields);
};

/** Writes the `agent test` command that sends every field the agent reads. */
const agentTestCommand = ({ id, transport }: AgentResource): string => {
  const input = exampleAt(mappedInputPointers(transport).map(splitJsonPointer));

  return `attest agent test ${id} --input ${shellWord(isString(input) ? input : JSON.stringify(input))}`;
};

/** Names the first field the agent reads that an input does not have, as `history/0/text`. */
const missingInputField = ({ transport }: AgentResource, input: JsonValue): string | undefined =>
  mappedInputPointers(transport)
    .find((pointer) => !resolveJsonPointer(input, pointer).found)
    ?.slice(1);

/** Field names that chat and question APIs give to the text of a user. */
const TEXT_FIELD = /^(?:content|input|message|prompt|query|question|text)$/iu;

/** Finds the body field that most likely holds the text of a user. */
const findTextField = (body: JsonValue | undefined, path: string[] = []): string[] | undefined => {
  if (!isJsonObject(body) && !isJsonArray(body)) return undefined;

  for (const [name, value] of Object.entries(body)) {
    const found =
      isString(value) && TEXT_FIELD.test(name)
        ? [...path, name]
        : findTextField(value, [...path, name]);

    if (found !== undefined) return found;
  }
};

/** Warns when a mapped request sends the same input-independent data for every case. */
const caseInputMappingWarning = (
  transport: Transport,
  { imported = false }: { imported?: boolean } = {},
): string | undefined => {
  const request = mappedRequest(transport);

  if (request === undefined || mappedInputPointers(transport).length > 0) return undefined;
  const field = imported ? findTextField(request.body) : undefined;

  const fix =
    field === undefined
      ? 'Write `{{input}}` in the request body or URL where the case input belongs.'
      : `Add \`--map-body ${shellWord(`${toJsonPointer(field)}=`)}\` to put the case input in the \`${field.join('/')}\` field.`;

  return `Every case would send the same request. ${fix}`;
};

export { agentTestCommand, caseInputMappingWarning, missingInputField };
