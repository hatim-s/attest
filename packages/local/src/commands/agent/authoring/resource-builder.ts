import {
  AGENT_RESOURCE_SCHEMA_ID,
  mapsInput,
  parseWithSchema,
  resourceIdSchema,
  type AgentResource,
  type HttpRequestTemplate,
  type StreamFormat,
} from '@tasdiq/contracts';
import * as Effect from 'effect/Effect';

import { parseJsonText } from '../../../internal/source-text.js';
import { LocalError } from '../../../errors/index.js';
import type { Mutable } from '../../shared/authored-object.js';
import { invalidRequest } from '../../shared/invalid-request.js';
import { parseArgvJson, parseDuration } from '../../shared/authoring-parsing.js';
import {
  parseJsonValues,
  parseRequestTemplate,
  parseSandboxJson,
  parseTcpReadiness,
  tokenizeCommand,
} from './input-parsers.js';
import {
  parseNameValuePairs,
  parseProcessEnvironment,
  parseSecretBindings,
} from '../../shared/secret-bindings.js';
import { validateAssembledAgent } from './resource-validation.js';
import type { AgentAddFields } from './types.js';
import {
  AGENT_ADD_FLAGS,
  COMMON_AUTHORING_FIELDS,
  FRESH_CWD_CONFLICTS,
  TRANSPORT_AUTHORING_FIELDS,
  TRANSPORT_SELECTORS,
  type TransportSelection,
} from './agent-add-flags.js';

const fieldIsProvided = (value: AgentAddFields[keyof AgentAddFields]): boolean =>
  value !== undefined && (!Array.isArray(value) || value.length > 0);

const flagOf = (field: keyof AgentAddFields): `--${string}` => `--${AGENT_ADD_FLAGS[field]}`;

/** The flags that name a command to start. */
const COMMAND_SELECTORS = new Set<keyof AgentAddFields>([
  'argvJson',
  'nativeCommand',
  'backgroundCommand',
  'jsonlCommand',
]);

/** Says which transport takes a flag that the chosen one does not. */
const incompatibleFieldHint = (
  field: keyof AgentAddFields,
  selected: TransportSelection,
): string => {
  const owners = TRANSPORT_SELECTORS.filter(([, transport]) =>
    TRANSPORT_AUTHORING_FIELDS[transport].has(field),
  ).map(([selector]) => selector);

  const flags = new Intl.ListFormat('en', { type: 'disjunction' }).format(owners.map(flagOf));

  if (owners.every((owner) => COMMAND_SELECTORS.has(owner)))
    return `${flagOf(field)} needs an agent that is a command. Add it with ${flags}, or leave ${flagOf(field)} out.`;

  return selected === 'native_http'
    ? '--native-http takes no mapping. Use tasdiq agent import --type curl.'
    : `${flagOf(field)} works with ${flags}.`;
};

/** Rejects every flag that the selected transport would otherwise silently discard. */
const assertApplicableAuthoringFlags = Effect.fn('assertApplicableAuthoringFlags')(function* (
  fields: AgentAddFields,
  selected: TransportSelection,
) {
  const allowed = TRANSPORT_AUTHORING_FIELDS[selected];
  const incompatibleFields: (keyof AgentAddFields)[] = [];

  // SAFETY: AGENT_ADD_FLAGS lists exactly the authored AgentAddFields keys.
  for (const field of Object.keys(AGENT_ADD_FLAGS) as (keyof AgentAddFields)[]) {
    if (
      fieldIsProvided(fields[field]) &&
      !COMMON_AUTHORING_FIELDS.has(field) &&
      !allowed.has(field)
    ) {
      incompatibleFields.push(field);
    }
  }

  if (incompatibleFields.length > 0) {
    const incompatibleOptions = incompatibleFields.map(flagOf).toSorted();

    const chosen = TRANSPORT_SELECTORS.find(
      ([field, transport]) => transport === selected && fields[field] !== undefined,
    )?.[0];

    return yield* new LocalError(
      'cli_usage',
      `${chosen === undefined ? 'This transport' : flagOf(chosen)} does not take ${incompatibleOptions.join(', ')}.`,
      {
        path: incompatibleOptions[0],
        hint: [
          ...new Set(incompatibleFields.map((field) => incompatibleFieldHint(field, selected))),
        ].join('\n'),
        details: { incompatible_options: incompatibleOptions },
      },
    );
  }

  if (
    selected === 'stream' &&
    fields.incrementalOutputMode !== undefined &&
    fields.incrementalOutputPointer === undefined
  ) {
    return yield* new LocalError(
      'cli_usage',
      'Option --incremental-output-mode requires --incremental-output-pointer.',
      {
        path: '--incremental-output-mode',
        hint: 'Add the event JSON Pointer to accumulate or remove the mode option.',
      },
    );
  }
});

/** Builds the one readiness check a background agent was given. */
const backgroundReadiness = Effect.fn('backgroundReadiness')(function* (
  fields: AgentAddFields,
): Effect.fn.Return<
  Extract<AgentResource['transport'], { kind: 'background_cli' }>['readiness'],
  LocalError
> {
  if (fields.readinessHttp !== undefined) return { kind: 'http', url: fields.readinessHttp };

  if (fields.readinessTcp !== undefined) {
    return { kind: 'tcp', ...(yield* parseTcpReadiness(fields.readinessTcp)) };
  }

  return { kind: 'stderr', pattern: fields.readinessStderr ?? '' };
});

const STREAM_BODY_EXAMPLES: Record<StreamFormat, string> = {
  'openai-chat':
    '{"model":"gpt-4o-mini","stream":true,"messages":[{"role":"user","content":"{{input}}"}]}',
  'ai-sdk-ui':
    '{"messages":[{"id":"tasdiq","role":"user","parts":[{"type":"text","text":"{{input}}"}]}]}',
  'anthropic-messages':
    '{"model":"claude-haiku-5-5","stream":true,"max_tokens":512,"messages":[{"role":"user","content":"{{input}}"}]}',
};

type StreamTransport = Extract<AgentResource['transport'], { kind: 'stream' }>;

/** Builds a custom stream mapping or a named preset with an explicit request body. */
const buildStreamTransport = Effect.fn('buildStreamTransport')(function* (
  url: string,
  fields: AgentAddFields,
  { headers }: Pick<HttpRequestTemplate, 'headers'>,
): Effect.fn.Return<StreamTransport, LocalError> {
  const { streamFormat } = fields;

  const example =
    streamFormat === undefined
      ? '{"messages":[{"role":"user","content":"{{input}}"}]}'
      : STREAM_BODY_EXAMPLES[streamFormat];

  const hint = `Example --body '${example}'`;

  if (streamFormat !== undefined && fields.body === undefined)
    return yield* new LocalError('cli_usage', `--stream-format ${streamFormat} requires --body.`, {
      path: '--body',
      hint,
    });

  const body =
    fields.body === undefined
      ? '{{request}}'
      : yield* parseJsonText(fields.body, { path: '--body', hint });

  const request = { url, method: 'POST' as const, body, headers };
  const stream = { kind: 'stream' as const, lifecycle: 'external' as const, request };

  if (streamFormat !== undefined) {
    if (
      [
        fields.streamFraming,
        fields.eventName,
        fields.terminalPointer,
        fields.terminalValues,
        fields.incrementalOutputPointer,
        fields.incrementalOutputMode,
        fields.responsePointer,
        fields.errorPointer,
        fields.tracePointer,
      ].some((option) => option !== undefined)
    )
      return yield* new LocalError(
        'cli_usage',
        '--stream-format cannot be combined with custom stream mapping flags.',
      );

    return { ...stream, format: streamFormat };
  }

  return {
    ...stream,
    format: 'custom',
    framing: fields.streamFraming ?? 'sse',
    event_name: fields.eventName,
    terminal_pointer: fields.terminalPointer ?? '/type',
    terminal_values: yield* parseJsonValues(
      fields.terminalValues ?? ['"result"'],
      '--terminal-value',
    ),
    result_pointer: fields.responsePointer ?? '/output',
    error_pointer: fields.errorPointer,
    trace_pointer: fields.tracePointer,
    incremental_output_pointer: fields.incrementalOutputPointer,
    incremental_output_mode:
      fields.incrementalOutputPointer === undefined
        ? undefined
        : (fields.incrementalOutputMode ?? 'text'),
  };
});

type CliTransport = Extract<AgentResource['transport'], { kind: 'native_cli' | 'mapped_cli' }>;

/** Applies shared foreground CLI fields and selects one stdout contract. */
const buildCliTransport = Effect.fn('buildCliTransport')(function* (
  fields: AgentAddFields,
  env: CliTransport['env'],
): Effect.fn.Return<CliTransport, LocalError> {
  const argv =
    fields.argvJson === undefined
      ? yield* tokenizeCommand(fields.nativeCommand ?? '')
      : yield* parseArgvJson(fields.argvJson);

  const stdout = fields.stdout ?? 'native';

  const conflictingField = fields.freshCwd
    ? FRESH_CWD_CONFLICTS.find((field) => fields[field] !== undefined)
    : undefined;

  if (conflictingField !== undefined)
    return yield* new LocalError(
      'cli_usage',
      `--fresh-cwd cannot be combined with --${AGENT_ADD_FLAGS[conflictingField]}.`,
      { path: '--fresh-cwd' },
    );

  const sandbox =
    fields.sandboxJson === undefined ? undefined : yield* parseSandboxJson(fields.sandboxJson);

  const cwd = fields.freshCwd ? { fresh: true as const } : fields.cwd;
  const common = { argv, env, cwd, sandbox, lifecycle: 'per_case' as const };

  const hasPointers = [fields.responsePointer, fields.errorPointer, fields.tracePointer].some(
    (field) => field !== undefined,
  );

  if (stdout !== 'json' && hasPointers)
    return yield* new LocalError(
      'cli_usage',
      'Response, error and trace pointers require --stdout json.',
    );

  if (stdout === 'native') {
    if (fields.stdin !== undefined)
      return yield* new LocalError('cli_usage', '--stdin requires --stdout text or --stdout json.');

    if (argv.some(mapsInput))
      return yield* new LocalError(
        'cli_usage',
        'Native CLI arguments cannot use input placeholders. Use --stdout text or --stdout json.',
        {
          path: '--argv-json',
        },
      );

    return { ...common, kind: 'native_cli' };
  }

  const template = fields.stdin;

  const stdin =
    template === undefined
      ? undefined
      : yield* parseJsonText(template, { path: '--stdin' }).pipe(
          Effect.orElseSucceed(() => template),
        );

  if (stdin !== undefined && !mapsInput(stdin) && !argv.some(mapsInput))
    return yield* new LocalError('cli_usage', 'stdin must map case input when argv does not.', {
      path: '--stdin',
    });

  const mapped = { ...common, kind: 'mapped_cli' as const, stdin };

  if (stdout === 'text') return { ...mapped, stdout };

  const extraction = hasPointers
    ? {
        result_pointer: fields.responsePointer,
        error_pointer: fields.errorPointer,
        trace_pointer: fields.tracePointer,
      }
    : undefined;

  return { ...mapped, stdout, extraction };
});

/** Normalizes non-interactive or wizard-populated add fields into one resource. */
const createAgentResource = Effect.fn('createAgentResource')(function* (fields: AgentAddFields) {
  const selections = TRANSPORT_SELECTORS.flatMap(([field, selection]) =>
    fields[field] === undefined ? [] : [selection],
  );

  if (selections.length !== 1) {
    return yield* new LocalError(
      selections.length === 0 ? 'cli_missing_input' : 'cli_usage',
      'Select exactly one agent transport.',
      {
        hint: 'Pass one of `--argv-json`, `--native-command`, `--native-http`, `--background-command`, `--jsonl-command`, `--stream-url`, `--websocket-url`, or `--callback-trigger-url`. For any other JSON API, save a cURL command that calls it in a file and run `tasdiq agent import <file> --as <agent-id>`.',
        details: {
          selected_transports: selections,
        },
      },
    );
  }

  yield* assertApplicableAuthoringFlags(fields, selections[0]!);

  const timeout =
    fields.timeout === undefined ? undefined : yield* parseDuration(fields.timeout, '--timeout');

  const name = fields.name?.trim() || fields.agentId;

  const env = yield* parseProcessEnvironment(fields);
  const processEnvironment = env === undefined ? {} : { env };

  const headers =
    fields.headerEnv === undefined || fields.headerEnv.length === 0
      ? {}
      : { headers: yield* parseSecretBindings(fields.headerEnv, { path: '--header-env' }) };

  let transport: AgentResource['transport'];

  if (fields.callbackTriggerUrl !== undefined) {
    const port = fields.callbackPort;

    // Number('') is 0, so the digit check keeps an empty value from selecting an ephemeral port.
    if (port !== undefined && (!/^\d+$/u.test(port) || Number(port) > 65_535)) {
      return yield* new LocalError(
        'cli_usage',
        'Callback port must be an integer from 0 to 65535.',
        {
          path: '--callback-port',
        },
      );
    }

    const listenPort = port === undefined ? undefined : Number(port);

    const triggerHeaders = {
      ...(yield* parseNameValuePairs(fields.header ?? [], {
        path: '--header',
        expected: 'NAME=VALUE for a trigger header',
      })),
      ...headers.headers,
    };

    const triggerQuery = yield* parseNameValuePairs(fields.query ?? [], {
      path: '--query',
      expected: 'NAME=VALUE for a trigger query value',
    });

    type CallbackTransport = Extract<AgentResource['transport'], { kind: 'callback' }>;

    const trigger: Mutable<CallbackTransport['trigger']> = {
      url: fields.callbackTriggerUrl,
      method: fields.callbackTriggerMethod ?? 'POST',
    };

    if (Object.keys(triggerHeaders).length > 0) trigger.headers = triggerHeaders;

    if (Object.keys(triggerQuery).length > 0) trigger.query = triggerQuery;

    const callback: Mutable<CallbackTransport> = {
      kind: 'callback',
      lifecycle: 'external',
      trigger,
    };

    if (fields.idempotencyHeader !== undefined)
      callback.idempotency_header = fields.idempotencyHeader;

    if (fields.callbackArtifactUrl !== undefined)
      callback.artifact_fetch = { url: fields.callbackArtifactUrl, method: 'GET' };

    if (fields.callbackTraceUrl !== undefined)
      callback.trace_fetch = { url: fields.callbackTraceUrl, method: 'GET' };

    if (listenPort !== undefined || fields.callbackPublicUrl !== undefined) {
      const receiver: Mutable<NonNullable<CallbackTransport['receiver']>> = {};

      if (listenPort !== undefined) receiver.listen_port = listenPort;

      if (fields.callbackPublicUrl !== undefined) receiver.public_url = fields.callbackPublicUrl;
      callback.receiver = receiver;
    }

    transport = callback;
  } else if (fields.nativeHttp !== undefined) {
    transport = {
      kind: 'http',
      lifecycle: 'external',
      response_mode: 'tasdiq_envelope',
      request: {
        url: fields.nativeHttp,
        method: 'POST',
        ...headers,
      },
      extraction: { result_pointer: '' },
    };
  } else if (fields.backgroundCommand !== undefined) {
    const readiness = [fields.readinessHttp, fields.readinessTcp, fields.readinessStderr].filter(
      (value) => value !== undefined,
    );

    if (readiness.length !== 1 || fields.invokeUrl === undefined) {
      return yield* new LocalError(
        'cli_missing_input',
        'A background agent needs an invoke URL and exactly one readiness check.',
        {
          path: '--invoke-url',
          hint: 'Pass --invoke-url plus one of --readiness-http, --readiness-tcp, or --readiness-stderr.',
        },
      );
    }

    type BackgroundTransport = Extract<AgentResource['transport'], { kind: 'background_cli' }>;

    const extraction: Mutable<BackgroundTransport['extraction']> = {
      result_pointer: fields.responsePointer ?? '/output',
    };

    const background: Mutable<BackgroundTransport> = {
      kind: 'background_cli',
      lifecycle: 'per_run',
      start_argv: yield* tokenizeCommand(fields.backgroundCommand),
      ...processEnvironment,
      readiness: yield* backgroundReadiness(fields),
      invoke: {
        url: fields.invokeUrl,
        method: 'POST',
        body: '{{request}}',
        ...headers,
      },
      extraction,
      stop_timeout_ms: yield* parseDuration(fields.stopTimeout ?? '5s', '--stop-timeout'),
    };

    if (fields.cwd !== undefined) background.cwd = fields.cwd;

    if (fields.errorPointer !== undefined) extraction.error_pointer = fields.errorPointer;

    if (fields.tracePointer !== undefined) extraction.trace_pointer = fields.tracePointer;

    if (fields.shutdownUrl !== undefined)
      background.shutdown = { url: fields.shutdownUrl, method: 'POST' };

    transport = background;
  } else if (fields.jsonlCommand !== undefined) {
    transport = {
      kind: 'jsonl_bridge',
      lifecycle: 'per_run',
      argv: yield* tokenizeCommand(fields.jsonlCommand),
      ...processEnvironment,
      concurrency: fields.bridgeConcurrency ?? 'serial',
      cancellation_grace_ms: yield* parseDuration(
        fields.cancellationGrace ?? '1s',
        '--cancel-grace',
      ),
    };

    if (fields.cwd !== undefined) transport = { ...transport, cwd: fields.cwd };
  } else if (fields.streamUrl !== undefined) {
    transport = yield* buildStreamTransport(fields.streamUrl, fields, headers);
  } else if (fields.webSocketUrl !== undefined) {
    const lifecycle = fields.webSocketLifecycle ?? 'per_run';
    transport = {
      kind: 'websocket',
      lifecycle,
      connection_mode:
        fields.connectionMode ?? (lifecycle === 'per_case' ? 'serial' : 'multiplexed'),
      framing: 'text_json',
      url: fields.webSocketUrl,
      ...headers,
      request_template: yield* parseRequestTemplate(
        fields.requestTemplate ?? '{"request_id":"{{request_id}}","request":"{{request}}"}',
      ),
      request_id_pointer: fields.requestIdPointer ?? '/request_id',
      acknowledgement_pointer: fields.acknowledgementPointer ?? '/type',
      acknowledgement_values: yield* parseJsonValues(
        fields.acknowledgementValues ?? ['"acknowledgement"'],
        '--acknowledgement-value',
      ),
      result_pointer: fields.responsePointer ?? '/output',
      error_pointer: fields.errorPointer ?? '/error',
      open_timeout_ms: yield* parseDuration(fields.openTimeout ?? '10s', '--open-timeout'),
      message_idle_timeout_ms: yield* parseDuration(fields.idleTimeout ?? '30s', '--idle-timeout'),
      attempt_timeout_ms: yield* parseDuration(fields.attemptTimeout ?? '60s', '--attempt-timeout'),
      ping_interval_ms: yield* parseDuration(fields.pingInterval ?? '15s', '--ping-interval'),
      close_timeout_ms: yield* parseDuration(fields.closeTimeout ?? '5s', '--close-timeout'),
      retry_boundary: 'before_acknowledgement',
      replay_after_acknowledgement: false,
    };

    if (fields.webSocketSubprotocol !== undefined)
      transport = { ...transport, subprotocol: fields.webSocketSubprotocol };

    if (fields.tracePointer !== undefined)
      transport = { ...transport, trace_pointer: fields.tracePointer };
  } else {
    transport = yield* buildCliTransport(fields, env);
  }

  const resource: Mutable<AgentResource> = {
    schema: AGENT_RESOURCE_SCHEMA_ID,
    id: fields.agentId,
    name,
    transport,
  };

  if (timeout !== undefined) resource.timeouts = { attempt_ms: timeout };

  if (fields.trace !== undefined) resource.capabilities = { trace: fields.trace };

  if (fields.headerEnv !== undefined && fields.headerEnv.length > 0) {
    resource.redaction = {
      headers: fields.headerEnv.map((binding) => binding.slice(0, binding.indexOf('='))),
    };
  }

  const id = parseWithSchema(resourceIdSchema, resource.id);

  if (!id.ok) {
    const issues = id.error.issues.map((issue) => ({ ...issue, path: ['id'] }));

    return yield* invalidRequest({ command: 'agent.add', document: resource, issues });
  }

  return yield* validateAssembledAgent(resource, 'Agent values do not match the resource schema.');
});

export { createAgentResource };
