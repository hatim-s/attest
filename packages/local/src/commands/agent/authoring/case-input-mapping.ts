import {
  caseInputPointers,
  isString,
  splitJsonPointer,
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

  const request = mappedRequest(transport);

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

  const items = Array.from(fields, (_, index) => fields.get(String(index)));

  // Fields named 0, 1 and so on are the items of a list.
  return items.every((item) => item !== undefined) ? items : Object.fromEntries(fields);
};

/** Writes the `agent test` command that sends every field the agent reads. */
const agentTestCommand = ({ id, transport }: AgentResource): string => {
  const input = exampleAt(mappedInputPointers(transport).map(splitJsonPointer));

  return `attest agent test ${id} --input ${shellWord(isString(input) ? input : JSON.stringify(input))}`;
};

/** Warns when a mapped request sends the same input-independent data for every case. */
const caseInputMappingWarning = (transport: Transport): string | undefined =>
  mappedRequest(transport) === undefined || mappedInputPointers(transport).length > 0
    ? undefined
    : 'No request field is mapped to the case input. Check the body, headers, query, or URL template.';

export { agentTestCommand, caseInputMappingWarning };
