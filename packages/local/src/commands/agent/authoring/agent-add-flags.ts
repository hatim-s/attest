/*
 * The `agent add` flag names and the transport matrix behind them. This module holds data and
 * pure derivations only, so CLI help can publish the conflict matrix without loading the
 * resource builder, its validators or the executor.
 */
import type { AgentAddFields } from './types.js';

/** The CLI flag, without dashes, that sets each agent add field. */
const AGENT_ADD_FLAGS: Readonly<Record<keyof AgentAddFields, string>> = {
  acknowledgementPointer: 'acknowledgement-pointer',
  acknowledgementValues: 'acknowledgement-value',
  agentId: 'agent-id',
  argvJson: 'argv-json',
  attemptTimeout: 'attempt-timeout',
  backgroundCommand: 'background-command',
  body: 'body',
  bridgeConcurrency: 'bridge-concurrency',
  callbackArtifactUrl: 'callback-artifact-url',
  callbackPort: 'callback-port',
  callbackPublicUrl: 'callback-public-url',
  callbackTraceUrl: 'callback-trace-url',
  callbackTriggerMethod: 'callback-trigger-method',
  callbackTriggerUrl: 'callback-trigger-url',
  cancellationGrace: 'cancel-grace',
  closeTimeout: 'close-timeout',
  connectionMode: 'connection-mode',
  cwd: 'cwd',
  env: 'env',
  envLiteral: 'env-literal',
  freshCwd: 'fresh-cwd',
  errorPointer: 'error-pointer',
  eventName: 'event-name',
  headerEnv: 'header-env',
  header: 'header',
  idempotencyHeader: 'idempotency-header',
  incrementalOutputMode: 'incremental-output-mode',
  incrementalOutputPointer: 'incremental-output-pointer',
  idleTimeout: 'idle-timeout',
  invokeUrl: 'invoke-url',
  stdout: 'stdout',
  jsonlCommand: 'jsonl-command',
  name: 'name',
  nativeCommand: 'native-command',
  nativeHttp: 'native-http',
  openTimeout: 'open-timeout',
  pingInterval: 'ping-interval',
  readinessHttp: 'readiness-http',
  readinessStderr: 'readiness-stderr',
  readinessTcp: 'readiness-tcp',
  requestIdPointer: 'request-id-pointer',
  requestTemplate: 'request-template',
  query: 'query',
  responsePointer: 'response-pointer',
  sandboxJson: 'sandbox-json',
  shutdownUrl: 'shutdown-url',
  stopTimeout: 'stop-timeout',
  stdin: 'stdin',
  streamFormat: 'stream-format',
  streamFraming: 'stream-framing',
  streamUrl: 'stream-url',
  terminalPointer: 'terminal-pointer',
  terminalValues: 'terminal-value',
  timeout: 'timeout',
  trace: 'trace',
  tracePointer: 'trace-pointer',
  webSocketLifecycle: 'websocket-lifecycle',
  webSocketSubprotocol: 'subprotocol',
  webSocketUrl: 'websocket-url',
};

const COMMON_AUTHORING_FIELDS = new Set<keyof AgentAddFields>(['agentId', 'name', 'trace']);

type TransportSelection =
  'background' | 'callback' | 'jsonl' | 'native_cli' | 'native_http' | 'stream' | 'websocket';

/** The flags that select a transport; exactly one may be passed. */
const TRANSPORT_SELECTORS: readonly (readonly [keyof AgentAddFields, TransportSelection])[] = [
  ['argvJson', 'native_cli'],
  ['nativeCommand', 'native_cli'],
  ['nativeHttp', 'native_http'],
  ['backgroundCommand', 'background'],
  ['jsonlCommand', 'jsonl'],
  ['streamUrl', 'stream'],
  ['webSocketUrl', 'websocket'],
  ['callbackTriggerUrl', 'callback'],
];

const TRANSPORT_AUTHORING_FIELDS: Readonly<Record<TransportSelection, Set<keyof AgentAddFields>>> =
  {
    native_cli: new Set([
      'argvJson',
      'nativeCommand',
      'cwd',
      'env',
      'envLiteral',
      'freshCwd',
      'sandboxJson',
      'timeout',
      'stdout',
      'stdin',
      'responsePointer',
      'errorPointer',
      'tracePointer',
    ]),
    native_http: new Set(['nativeHttp', 'headerEnv', 'timeout']),
    callback: new Set([
      'callbackArtifactUrl',
      'callbackPort',
      'callbackPublicUrl',
      'callbackTraceUrl',
      'callbackTriggerMethod',
      'callbackTriggerUrl',
      'header',
      'headerEnv',
      'idempotencyHeader',
      'query',
      'timeout',
    ]),
    background: new Set([
      'backgroundCommand',
      'cwd',
      'env',
      'envLiteral',
      'errorPointer',
      'headerEnv',
      'invokeUrl',
      'readinessHttp',
      'readinessStderr',
      'readinessTcp',
      'responsePointer',
      'shutdownUrl',
      'stopTimeout',
      'tracePointer',
      'timeout',
    ]),
    jsonl: new Set([
      'jsonlCommand',
      'cwd',
      'env',
      'envLiteral',
      'bridgeConcurrency',
      'cancellationGrace',
      'timeout',
    ]),
    stream: new Set([
      'streamUrl',
      'streamFormat',
      'streamFraming',
      'body',
      'headerEnv',
      'errorPointer',
      'eventName',
      'incrementalOutputMode',
      'incrementalOutputPointer',
      'responsePointer',
      'terminalPointer',
      'terminalValues',
      'tracePointer',
      'timeout',
    ]),
    websocket: new Set([
      'acknowledgementPointer',
      'acknowledgementValues',
      'attemptTimeout',
      'closeTimeout',
      'connectionMode',
      'errorPointer',
      'headerEnv',
      'idleTimeout',
      'openTimeout',
      'pingInterval',
      'requestIdPointer',
      'requestTemplate',
      'responsePointer',
      'tracePointer',
      'webSocketLifecycle',
      'webSocketSubprotocol',
      'webSocketUrl',
    ]),
  };

const FRESH_CWD_CONFLICTS = ['cwd', 'sandboxJson'] as const;

/**
 * Lists, per `agent add` flag, the transport-selecting flags it cannot be combined with; a
 * selector also conflicts with the other selectors and with every flag its transport rejects.
 * Help publishes this so callers learn the matrix `createAgentResource` enforces.
 */
const agentAddFlagConflicts = (): Record<string, string[]> => {
  const selectors = new Set(TRANSPORT_SELECTORS.map(([field]) => field));
  const conflicts = new Map<keyof AgentAddFields, (keyof AgentAddFields)[]>();

  const add = (field: keyof AgentAddFields, other: keyof AgentAddFields): void => {
    const existing = conflicts.get(field) ?? [];

    if (!existing.includes(other)) conflicts.set(field, [...existing, other]);
  };

  for (const [selector, transport] of TRANSPORT_SELECTORS) {
    for (const [other] of TRANSPORT_SELECTORS) if (other !== selector) add(selector, other);

    // SAFETY: AGENT_ADD_FLAGS lists exactly the authored AgentAddFields keys.
    for (const field of Object.keys(AGENT_ADD_FLAGS) as (keyof AgentAddFields)[]) {
      if (selectors.has(field) || COMMON_AUTHORING_FIELDS.has(field)) continue;

      if (TRANSPORT_AUTHORING_FIELDS[transport].has(field)) continue;
      add(field, selector);
      add(selector, field);
    }
  }

  for (const field of FRESH_CWD_CONFLICTS) {
    add('freshCwd', field);
    add(field, 'freshCwd');
  }

  return Object.fromEntries(
    [...conflicts].map(([field, others]) => [
      AGENT_ADD_FLAGS[field],
      others.map((other) => AGENT_ADD_FLAGS[other]),
    ]),
  );
};

export {
  AGENT_ADD_FLAGS,
  COMMON_AUTHORING_FIELDS,
  FRESH_CWD_CONFLICTS,
  TRANSPORT_AUTHORING_FIELDS,
  TRANSPORT_SELECTORS,
  agentAddFlagConflicts,
  type TransportSelection,
};
