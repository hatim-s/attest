import * as Effect from 'effect/Effect';
import {
  isString,
  type AgentResource,
  type HttpHeaderValue,
  type MetricResource,
} from '@attest/contracts';
import { boundSecretValues } from '@attest/executor/invoke';

import { isLiteralTemplateValue } from '../../../internal/template-value.js';
import { readSecretReference, referenceSecretValues } from './metric-secrets.js';

type Binding = { place: 'env' | 'headers' | 'query'; name: string; value: HttpHeaderValue };

type RequestFields = {
  headers?: Record<string, HttpHeaderValue>;
  query?: Record<string, HttpHeaderValue>;
};

const bindingsIn = (
  place: Binding['place'],
  values: Record<string, HttpHeaderValue> | undefined,
): Binding[] => Object.entries(values ?? {}).map(([name, value]) => ({ place, name, value }));

const requestBindings = (request: RequestFields | undefined): Binding[] => [
  ...bindingsIn('headers', request?.headers),
  ...bindingsIn('query', request?.query),
];

/** Lists every place of a transport that can hold a secret reference. */
const transportBindings = (transport: AgentResource['transport']): Binding[] => {
  switch (transport.kind) {
    case 'native_cli':
    case 'mapped_cli':
    case 'jsonl_bridge':
      return bindingsIn('env', transport.env);
    case 'background_cli':
      return [
        ...bindingsIn('env', transport.env),
        ...requestBindings(transport.invoke),
        ...requestBindings(transport.shutdown),
      ];
    case 'websocket':
      return bindingsIn('headers', transport.headers);
    case 'http':
    case 'stream':
      return requestBindings(transport.request);
    case 'polling':
      return requestBindings(transport.submit);
    case 'callback':
      return [transport.trigger, transport.artifact_fetch, transport.trace_fetch].flatMap(
        requestBindings,
      );
  }
};

/** Returns the argv a process transport launches, or none for network transports. */
const transportArgv = (transport: AgentResource['transport']): readonly string[] => {
  if ('argv' in transport) return transport.argv;

  return 'start_argv' in transport ? transport.start_argv : [];
};

/**
 * Reads each reference by itself. One that cannot be read adds nothing: the agent or metric that
 * needs it reports the failure, and its other values must still be hidden. A file that Attest refuses
 * to use because other users can open it is still read here, since a hook or an agent can open it too.
 */
const readBindings = (bindings: readonly Binding[], projectRoot: string) =>
  Effect.forEach(bindings, ({ value }) =>
    isLiteralTemplateValue(value)
      ? Effect.succeed<readonly string[]>([])
      : readSecretReference(value, projectRoot, { allowSharedFile: true }).pipe(
          Effect.map((secret): readonly string[] => referenceSecretValues(value, secret)),
          Effect.orElseSucceed((): readonly string[] => []),
        ),
  ).pipe(Effect.map((values) => values.flat()));

/** Lists the plain values an agent marks for redaction in its headers, query and argv. */
const markedLiterals = ({ redaction, transport }: AgentResource): string[] => {
  const headers = new Set(redaction?.headers?.map((name) => name.toLowerCase()));
  const query = new Set(redaction?.query);
  const argv = transportArgv(transport);

  const values = transportBindings(transport).flatMap(({ place, name, value }) => {
    const marked =
      (place === 'headers' && headers.has(name.toLowerCase())) ||
      (place === 'query' && query.has(name));

    return marked && isString(value) ? [value] : [];
  });

  return [
    ...values,
    ...(redaction?.argv_positions ?? []).flatMap((position) => argv[position] ?? []),
  ].flatMap(boundSecretValues);
};

/**
 * Lists the values to hide for one agent without starting it. It never fails, and it does not need
 * the agent's folder, command or other variables to be in order.
 */
const readAgentSecrets = (agent: AgentResource, projectRoot: string) =>
  Effect.map(readBindings(transportBindings(agent.transport), projectRoot), (secrets) => [
    ...secrets,
    ...markedLiterals(agent),
  ]);

/** Lists the values bound to one metric. Only commands and HTTP graders can have any. */
const readMetricSecrets = ({ definition }: MetricResource, projectRoot: string) => {
  switch (definition.kind) {
    case 'exec':
      return readBindings(bindingsIn('env', definition.env), projectRoot);
    case 'http':
      return readBindings(requestBindings(definition.request), projectRoot);
    case 'assertion':
    case 'judge':
      return Effect.succeed<string[]>([]);
  }
};

export { readAgentSecrets, readMetricSecrets };
