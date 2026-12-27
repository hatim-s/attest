import {
  agentResourceSchema,
  parseWithSchema,
  unsupportedInputPlaceholder,
  type AgentResource,
  type HttpRequestTemplate,
} from '@attest/contracts';
import * as Effect from 'effect/Effect';

import { LocalError } from '../../../errors/index.js';
import { isSensitiveFieldName } from '../../../internal/redaction.js';
import { schemaIssueDiagnostics } from '../../../internal/schema-issue-diagnostics.js';
import {
  assertSafeHttpTemplate,
  findLiteralSensitiveEntry,
  findSensitiveBodyField,
} from './http-template-validation.js';

type TimeoutField = keyof NonNullable<AgentResource['timeouts']>;

type LimitField = keyof NonNullable<AgentResource['limits']>;

/** The HTTP native envelope reuses the direct invoker, so its policy matches native_cli. */
type PolicyKind = AgentResource['transport']['kind'] | 'http_envelope';

const UNSUPPORTED_TIMEOUTS: Readonly<Record<PolicyKind, readonly TimeoutField[]>> = {
  background_cli: [],
  callback: ['run_ms'],
  http: ['run_ms'],
  http_envelope: ['connect_ms', 'first_byte_ms', 'idle_ms', 'run_ms'],
  jsonl_bridge: ['connect_ms'],
  native_cli: ['connect_ms', 'first_byte_ms', 'idle_ms', 'run_ms'],
  mapped_cli: ['connect_ms', 'first_byte_ms', 'idle_ms', 'run_ms'],
  polling: ['run_ms'],
  stream: ['run_ms'],
  websocket: ['connect_ms', 'first_byte_ms', 'idle_ms', 'attempt_ms', 'run_ms'],
};

// Artifact caps apply to every transport's parsed response, so no row lists them.
const UNSUPPORTED_LIMITS: Readonly<Record<PolicyKind, readonly LimitField[]>> = {
  background_cli: ['event_count', 'event_bytes'],
  callback: ['event_count', 'event_bytes', 'total_evidence_bytes'],
  http: ['event_count', 'event_bytes', 'total_evidence_bytes'],
  http_envelope: ['request_bytes', 'event_count', 'event_bytes', 'total_evidence_bytes'],
  jsonl_bridge: [],
  native_cli: ['request_bytes', 'event_count', 'event_bytes', 'total_evidence_bytes'],
  mapped_cli: ['request_bytes', 'event_count', 'event_bytes', 'total_evidence_bytes'],
  polling: ['event_count', 'event_bytes', 'total_evidence_bytes'],
  stream: ['response_bytes'],
  websocket: [],
};

const isLoopbackHost = (host: string): boolean =>
  host === 'localhost' || host === '::1' || host.startsWith('127.');

/** Every header and query name the agent redacts must exist on one of its request templates. */
const assertRedactionTargets = Effect.fn('assertRedactionTargets')(function* (
  agent: AgentResource,
  requests: readonly Pick<HttpRequestTemplate, 'headers' | 'query'>[],
) {
  for (const name of agent.redaction?.headers ?? []) {
    const exists = requests.some(({ headers }) =>
      Object.keys(headers ?? {}).some((header) => header.toLowerCase() === name.toLowerCase()),
    );

    if (!exists) {
      return yield* new LocalError('project_invalid', 'A header redaction target does not exist.', {
        path: `/agent/redaction/headers/${name}`,
      });
    }
  }

  for (const name of agent.redaction?.query ?? []) {
    if (!requests.some(({ query }) => Object.hasOwn(query ?? {}, name))) {
      return yield* new LocalError('project_invalid', 'A query redaction target does not exist.', {
        path: `/agent/redaction/query/${name}`,
      });
    }
  }
});

/** Rejects authored credentials and runtime policies outside the implemented adapter slice. */
// BOUNDARY: Authored transport resources cross the execution boundary here; secret references, headers and credential arguments are checked before invocation.
const validateNativeAgentResource = Effect.fn('validateNativeAgentResource')(function* (
  agent: AgentResource,
) {
  const transport = agent.transport;
  const kind = transport.kind;

  const policyKind: PolicyKind =
    kind === 'http' && transport.response_mode === 'attest_envelope' ? 'http_envelope' : kind;

  const unsupportedTimeout = UNSUPPORTED_TIMEOUTS[policyKind].find(
    (field) => agent.timeouts?.[field] !== undefined,
  );

  const unsupportedLimit = UNSUPPORTED_LIMITS[policyKind].find(
    (field) => agent.limits?.[field] !== undefined,
  );

  if (unsupportedTimeout !== undefined || unsupportedLimit !== undefined) {
    const section = unsupportedTimeout === undefined ? 'limits' : 'timeouts';
    const field = unsupportedTimeout ?? unsupportedLimit!;

    return yield* new LocalError(
      'project_invalid',
      'This runtime policy is unsupported by the adapter.',
      {
        path: `/agent/${section}/${field}`,
        hint: 'Remove the unsupported phase or select an adapter that enforces it.',
      },
    );
  }

  if (
    ((kind === 'native_cli' || kind === 'mapped_cli') &&
      agent.retry !== undefined &&
      agent.retry.backoff.kind !== 'none') ||
    (kind === 'jsonl_bridge' && (agent.retry?.retries ?? 0) > 0)
  ) {
    return yield* new LocalError(
      'project_invalid',
      'This retry policy is unsafe for the adapter.',
      {
        path: '/agent/retry',
        hint:
          kind === 'jsonl_bridge'
            ? 'Set retries to zero; a sent bridge request is never replayed.'
            : 'Use deterministic no-backoff retries for native per-case probes.',
      },
    );
  }

  if (
    transport.kind === 'native_cli' ||
    transport.kind === 'mapped_cli' ||
    transport.kind === 'background_cli' ||
    transport.kind === 'jsonl_bridge'
  ) {
    const argv =
      transport.kind === 'background_cli'
        ? transport.start_argv
        : transport.kind === 'mapped_cli'
          ? transport.command
          : transport.argv;

    if (transport.kind === 'mapped_cli') {
      const unsupported = unsupportedInputPlaceholder([...argv, transport.stdin ?? null]);

      if (unsupported !== undefined)
        return yield* new LocalError(
          'project_invalid',
          `Unsupported CLI placeholder ${unsupported}.`,
        );

      const sensitive =
        transport.stdin === undefined ? undefined : findSensitiveBodyField(transport.stdin);

      if (sensitive !== undefined)
        return yield* new LocalError(
          'project_invalid',
          'CLI stdin templates cannot contain credential-like fields.',
          { path: `/agent/transport/stdin${sensitive}` },
        );
    }

    for (const position of agent.redaction?.argv_positions ?? []) {
      if (position >= argv.length) {
        return yield* new LocalError(
          'project_invalid',
          'An argv redaction position is out of range.',
          {
            path: `/agent/redaction/argv_positions/${position}`,
          },
        );
      }
    }

    const sensitivePosition = argv.findIndex((argument) => isSensitiveFieldName(argument));

    if (sensitivePosition >= 0) {
      return yield* new LocalError(
        'project_invalid',
        'Native argv cannot contain credential-like literals.',
        {
          path: `/agent/transport/argv/${sensitivePosition}`,
          hint: 'Pass credentials through an environment secret reference.',
        },
      );
    }

    if (transport.kind === 'jsonl_bridge') return;

    if (transport.kind === 'native_cli' || transport.kind === 'mapped_cli') return;

    if (transport.readiness.kind === 'stderr') {
      const { pattern } = transport.readiness;
      yield* Effect.try({
        try: () => new RegExp(pattern, 'u'),
        catch: (cause) =>
          new LocalError('project_invalid', 'Background readiness regex is invalid.', {
            path: '/agent/transport/readiness/pattern',
            cause,
          }),
      });
    }

    const requests = [
      { request: transport.invoke, path: '/agent/transport/invoke' },
      ...(transport.shutdown === undefined
        ? []
        : [{ request: transport.shutdown, path: '/agent/transport/shutdown' }]),
    ];

    const readinessUrl =
      transport.readiness.kind === 'http'
        ? yield* assertSafeHttpTemplate(
            { url: transport.readiness.url, method: 'GET' },
            '/agent/transport/readiness/url',
          )
        : undefined;

    for (const { request, path } of requests) {
      const url = yield* assertSafeHttpTemplate(request, path);

      if (!isLoopbackHost(url.hostname)) {
        return yield* new LocalError(
          'project_invalid',
          'Background agents require loopback HTTP endpoints.',
          {
            path: `${path}/url`,
          },
        );
      }
    }

    if (readinessUrl !== undefined && !isLoopbackHost(readinessUrl.hostname)) {
      return yield* new LocalError(
        'project_invalid',
        'Background readiness requires a loopback URL.',
        {
          path: '/agent/transport/readiness/url',
        },
      );
    }

    if (transport.readiness.kind === 'tcp' && !isLoopbackHost(transport.readiness.host)) {
      return yield* new LocalError(
        'project_invalid',
        'Background TCP readiness requires a loopback host.',
        {
          path: '/agent/transport/readiness/host',
        },
      );
    }

    return;
  }

  if (transport.kind === 'websocket') {
    const sensitiveTemplateField = findSensitiveBodyField(transport.request_template);

    if (sensitiveTemplateField !== undefined) {
      return yield* new LocalError(
        'project_invalid',
        'WebSocket request templates cannot contain credential-like fields.',
        {
          path: `/agent/transport/request_template${sensitiveTemplateField}`,
          hint: 'Move credentials to an environment-backed header reference such as `--header-env Authorization=TOKEN_ENV`.',
        },
      );
    }

    const templateUrl = transport.url;

    const url = yield* Effect.try({
      try: () => new URL(templateUrl.replaceAll(/\{\{[^}]+\}\}/gu, 'placeholder')),
      catch: (cause) =>
        new LocalError('project_invalid', 'WebSocket URL template is invalid.', {
          path: '/agent/transport/url',
          cause,
        }),
    });

    if (url.username.length > 0 || url.password.length > 0) {
      return yield* new LocalError(
        'project_invalid',
        'WebSocket URLs cannot contain credentials.',
        {
          path: '/agent/transport/url',
          hint: 'Move credentials to an environment-backed header reference.',
        },
      );
    }

    const literalHeader = findLiteralSensitiveEntry(transport.headers);

    if (literalHeader !== undefined) {
      return yield* new LocalError(
        'project_invalid',
        'Sensitive WebSocket headers must use references.',
        {
          path: `/agent/transport/headers/${literalHeader}`,
          hint: 'Use `{ "from_env": "VARIABLE_NAME" }`; literal secrets are never authored.',
        },
      );
    }

    for (const [name, value] of url.searchParams) {
      if (isSensitiveFieldName(name) && value.length > 0) {
        return yield* new LocalError(
          'project_invalid',
          'Sensitive WebSocket query values are unsupported.',
          {
            path: '/agent/transport/url',
            hint: 'Move credentials to an environment-backed header reference.',
          },
        );
      }
    }

    return;
  }

  if (transport.kind === 'callback') {
    const templates = (
      [
        ['trigger', transport.trigger],
        ['artifact_fetch', transport.artifact_fetch],
        ['trace_fetch', transport.trace_fetch],
      ] as const
    ).flatMap(([field, request]) => (request === undefined ? [] : [{ field, request }]));

    for (const { field, request } of templates) {
      const urlSlot =
        field === 'artifact_fetch'
          ? '{{artifact_id}}'
          : field === 'trace_fetch'
            ? '{{trace_ref}}'
            : undefined;

      yield* assertSafeHttpTemplate(request, `/agent/transport/${field}`, urlSlot);
    }

    const publicUrl = transport.receiver?.public_url;

    // The agent sends the bearer token to this URL, so it must not cross the network in clear text.
    if (publicUrl !== undefined) {
      const path = '/agent/transport/receiver/public_url';
      const url = yield* assertSafeHttpTemplate({ url: publicUrl, method: 'POST' }, path);

      if (
        publicUrl.includes('{{') ||
        (url.protocol !== 'https:' && !isLoopbackHost(url.hostname))
      ) {
        return yield* new LocalError(
          'project_invalid',
          'The callback public URL must use HTTPS unless it is loopback.',
          { path, hint: 'Use an https:// URL without placeholders.' },
        );
      }
    }

    yield* assertRedactionTargets(
      agent,
      templates.map(({ request }) => request),
    );

    return;
  }

  const request = transport.kind === 'polling' ? transport.submit : transport.request;
  const requestPath = `/agent/transport/${transport.kind === 'polling' ? 'submit' : 'request'}`;

  if (
    transport.kind === 'http' &&
    transport.response_mode === 'attest_envelope' &&
    (request.method !== 'POST' ||
      request.body !== undefined ||
      request.query !== undefined ||
      transport.extraction.result_pointer !== '' ||
      transport.extraction.error_pointer !== undefined ||
      transport.extraction.trace_pointer !== undefined ||
      transport.extraction.remote_job_id_pointer !== undefined)
  ) {
    return yield* new LocalError(
      'project_invalid',
      'Native-envelope HTTP mapping is inconsistent.',
      {
        path: '/agent/transport/response_mode',
        hint: 'Use the canonical POST envelope shape or select mapped response mode.',
      },
    );
  }

  const origin = yield* assertSafeHttpTemplate(request, requestPath);

  if (transport.kind === 'polling' && transport.status_url_template !== undefined) {
    const status = yield* assertSafeHttpTemplate(
      { url: transport.status_url_template, method: 'GET' },
      '/agent/transport/status_url_template',
      '{{job_id}}',
    );

    if (status.origin !== origin.origin) {
      return yield* new LocalError(
        'project_invalid',
        'Polling status URL must retain submit origin.',
        {
          path: '/agent/transport/status_url_template',
        },
      );
    }
  }

  if (
    transport.kind === 'stream' &&
    !('format' in transport) &&
    transport.incremental_output_pointer !== undefined &&
    transport.incremental_output_mode === undefined
  ) {
    return yield* new LocalError(
      'project_invalid',
      'Streaming accumulation requires an explicit mode.',
      {
        path: '/agent/transport/incremental_output_mode',
      },
    );
  }

  yield* assertRedactionTargets(agent, [request]);
});

/** Decodes an assembled agent and checks policies before returning the canonical resource. */
const validateAssembledAgent = Effect.fn('validateAssembledAgent')(function* (
  resource: AgentResource,
  message: string,
  path?: string,
) {
  const parsed = parseWithSchema(agentResourceSchema, resource);

  if (!parsed.ok) {
    return yield* new LocalError('cli_usage', message, {
      path,
      details: { diagnostics: schemaIssueDiagnostics(parsed.error.issues) },
    });
  }

  yield* validateNativeAgentResource(parsed.value);

  return parsed.value;
});

export { validateAssembledAgent, validateNativeAgentResource };
