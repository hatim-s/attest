import { safeIntegerSchema } from '../../schema/scalars.js';
import { isString } from '../shared.js';
import * as Schema from 'effect/Schema';

import {
  durationMillisecondsSchema,
  environmentNameSchema,
  jsonPointerSchema,
  checkPollingSchedule,
  pollingStatusFields,
  relativePathSchema,
  processEnvironmentSchema,
  templateValueSchema,
} from '../shared.js';
import { reportDuplicates } from '../../internal/duplicates.js';
import { mapsInput, unsupportedInputPlaceholder } from '../../agent/request-placeholders.js';
import { webSocketTransportSchema } from '../../agent/websocket-contract.js';

const httpUrlTemplateSchema = Schema.String.check(
  Schema.isPattern(/^https?:\/\/\S+$/u, { message: 'must be an HTTP or HTTPS URL template' }),
);

const httpHeaderValueSchema = Schema.Union([
  Schema.Struct({ from_env: environmentNameSchema, scheme: Schema.Literal('Bearer') }),
  templateValueSchema,
]);

/** Builds a foreign HTTP request before normalization at the runner boundary. */
const httpRequestTemplateSchema = Schema.Struct({
  url: httpUrlTemplateSchema,
  method: Schema.Literals(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
  headers: Schema.optional(Schema.Record(Schema.String, httpHeaderValueSchema)),
  query: Schema.optional(Schema.Record(Schema.String, templateValueSchema)),
  body: Schema.optional(Schema.Json),
  body_encoding: Schema.optional(Schema.Literals(['json', 'raw'])),
})
  .check(
    Schema.makeFilter((request) => {
      const context: Schema.FilterIssue[] = [];

      if (request.body_encoding === 'raw' && !isString(request.body)) {
        context.push({
          path: ['body'],
          issue: 'must be a string when body_encoding is raw',
        });
      }

      if (request.body === undefined && request.body_encoding !== undefined) {
        context.push({
          path: ['body_encoding'],
          issue: 'requires a body',
        });
      }

      return context;
    }),
  )
  .annotate({ identifier: 'HttpRequestTemplate' });

/** Extracts a normalized agent outcome from a foreign response or terminal event. */
const responseExtractionSchema = Schema.Struct({
  result_pointer: jsonPointerSchema,
  error_pointer: Schema.optional(jsonPointerSchema),
  trace_pointer: Schema.optional(jsonPointerSchema),
  remote_job_id_pointer: Schema.optional(jsonPointerSchema),
}).annotate({ identifier: 'ResponseExtraction' });

/**
 * A process argv with at least an executable. The length check aborts on failure, so the
 * refinement only runs on a non-empty array; it gives the decoded value a non-empty tuple type
 * so spawners need no empty case and an empty argv reports one issue.
 */
const argvSchema = Schema.Array(Schema.String)
  .check(Schema.isMinLength(1).abort())
  .pipe(Schema.refine((argv): argv is readonly [string, ...string[]] => argv.length > 0))
  .check(
    Schema.makeFilter((argv) =>
      argv[0].includes('{{')
        ? {
            path: [0],
            issue: 'The executable must be fixed. Use placeholders in arguments or stdin.',
          }
        : undefined,
    ),
  );

const literalRelativePathSchema = relativePathSchema.check(
  Schema.isPattern(/^[^*?\[\]{}]+$/u, { message: 'must not contain glob metacharacters' }),
);

/** Uploads one project file into a Vercel sandbox before agent invocation. */
const vercelSandboxFileSchema = Schema.Struct({
  source: literalRelativePathSchema,
  destination: literalRelativePathSchema,
  mode: Schema.optional(
    safeIntegerSchema
      .check(Schema.isGreaterThanOrEqualTo(0))
      .check(Schema.isLessThanOrEqualTo(0o777)),
  ),
});

/** Copies one sandbox artifact back into the project after agent invocation. */
const vercelSandboxArtifactSchema = Schema.Struct({
  source: literalRelativePathSchema,
  destination: literalRelativePathSchema,
});

/** Canonicalizes safe authored paths without consulting host-platform path rules. */
const canonicalRelativePath = (path: string): string =>
  path
    .replaceAll('\\', '/')
    .split('/')
    .filter((segment) => segment.length > 0 && segment !== '.')
    .join('/');

/** Configures an isolated Vercel sandbox for one native CLI case. */
const vercelSandboxSchema = Schema.Struct({
  kind: Schema.Literal('vercel'),
  image: Schema.optional(Schema.NonEmptyString),
  files: Schema.Array(vercelSandboxFileSchema),
  artifacts: Schema.optional(Schema.Array(vercelSandboxArtifactSchema)),
  artifact_directory: Schema.optional(relativePathSchema),
}).check(
  Schema.makeFilter((sandbox) => {
    const context: Schema.FilterIssue[] = []; // Aliased destinations would overwrite sandbox files or host artifacts.
    reportDuplicates({
      values: sandbox.files.map(({ destination }) => canonicalRelativePath(destination)),
      pathFor: (index) => ['files', index, 'destination'],
      label: 'file destination',
      context,
    });
    reportDuplicates({
      values: (sandbox.artifacts ?? []).map(({ destination }) =>
        canonicalRelativePath(destination),
      ),
      pathFor: (index) => ['artifacts', index, 'destination'],
      label: 'artifact destination',
      context,
    });

    return context;
  }),
);

const foregroundProcessFields = {
  lifecycle: Schema.Literal('per_case'),
  argv: argvSchema,
  cwd: Schema.optional(
    Schema.Union([relativePathSchema, Schema.Struct({ fresh: Schema.Literal(true) })]),
  ),
  env: Schema.optional(processEnvironmentSchema),
  sandbox: Schema.optional(vercelSandboxSchema),
};

/** Rejects a fresh local directory when a sandbox supplies the workspace. */
const checkForegroundCwd = Schema.makeFilter(
  (transport: Schema.Struct<typeof foregroundProcessFields>['Type']) =>
    transport.cwd !== undefined && !isString(transport.cwd) && transport.sandbox !== undefined
      ? { path: ['cwd'], issue: 'A sandbox already starts in its own workspace.' }
      : undefined,
);

const nativeForegroundTransportSchema = Schema.Struct({
  kind: Schema.Literal('native_cli'),
  ...foregroundProcessFields,
}).check(
  checkForegroundCwd,
  Schema.makeFilter((transport) =>
    transport.argv.some(mapsInput)
      ? {
          path: ['argv'],
          issue:
            'Native CLI arguments cannot use input placeholders. Use --stdout text or --stdout json.',
        }
      : undefined,
  ),
);

const cliStdoutSchema = Schema.Literals(['native', 'text', 'json']);

const mappedCliFields = {
  kind: Schema.Literal('mapped_cli'),
  ...foregroundProcessFields,
  stdin: Schema.optional(Schema.Json),
};

const mappedCliTransportSchema = Schema.Union([
  Schema.Struct({ ...mappedCliFields, stdout: Schema.Literal('text') }),
  Schema.Struct({
    ...mappedCliFields,
    stdout: Schema.Literal('json'),
    extraction: Schema.optional(
      Schema.Struct({
        result_pointer: Schema.optional(responseExtractionSchema.fields.result_pointer),
        error_pointer: responseExtractionSchema.fields.error_pointer,
        trace_pointer: responseExtractionSchema.fields.trace_pointer,
      }),
    ),
  }),
]).check(
  checkForegroundCwd,
  Schema.makeFilter((transport) => {
    const unsupported = unsupportedInputPlaceholder([...transport.argv, transport.stdin ?? null]);

    if (unsupported !== undefined)
      return `${unsupported} is not a placeholder. Use {{input}} for the whole case input or {{input/question}} for one field.`;

    if (
      transport.stdin !== undefined &&
      !mapsInput(transport.stdin) &&
      !transport.argv.some(mapsInput)
    )
      return { path: ['stdin'], issue: 'stdin must map case input when argv does not.' };
  }),
);

type MappedCliTransport = typeof mappedCliTransportSchema.Type;

type MappedCliMapping =
  | Pick<Extract<MappedCliTransport, { stdout: 'text' }>, 'stdout' | 'stdin'>
  | Pick<Extract<MappedCliTransport, { stdout: 'json' }>, 'stdout' | 'stdin' | 'extraction'>;

const backgroundReadinessSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('http'), url: httpUrlTemplateSchema }),
  Schema.Struct({
    kind: Schema.Literal('tcp'),
    host: Schema.NonEmptyString,
    port: safeIntegerSchema
      .check(Schema.isGreaterThanOrEqualTo(1))
      .check(Schema.isLessThanOrEqualTo(65_535)),
  }),
  Schema.Struct({
    kind: Schema.Literal('stderr'),
    pattern: Schema.NonEmptyString.check(Schema.isMaxLength(512)),
  }),
]);

const nativeBackgroundTransportSchema = Schema.Struct({
  kind: Schema.Literal('background_cli'),
  lifecycle: Schema.Literal('per_run'),
  start_argv: argvSchema,
  cwd: Schema.optional(relativePathSchema),
  env: Schema.optional(processEnvironmentSchema),
  readiness: backgroundReadinessSchema,
  invoke: httpRequestTemplateSchema,
  extraction: responseExtractionSchema,
  shutdown: Schema.optional(httpRequestTemplateSchema),
  stop_timeout_ms: durationMillisecondsSchema,
});

const jsonlBridgeTransportSchema = Schema.Struct({
  kind: Schema.Literal('jsonl_bridge'),
  lifecycle: Schema.Literal('per_run'),
  argv: argvSchema,
  cwd: Schema.optional(relativePathSchema),
  env: Schema.optional(processEnvironmentSchema),
  concurrency: Schema.Literals(['serial', 'multiplexed']),
  cancellation_grace_ms: durationMillisecondsSchema,
});

const httpTransportSchema = Schema.Struct({
  kind: Schema.Literal('http'),
  lifecycle: Schema.Literal('external'),
  response_mode: Schema.Literals(['attest_envelope', 'mapped']),
  request: httpRequestTemplateSchema,
  extraction: responseExtractionSchema,
});

const pollingTransportSchema = Schema.Struct({
  kind: Schema.Literal('polling'),
  lifecycle: Schema.Literal('external'),
  submit: httpRequestTemplateSchema,
  ...pollingStatusFields(httpUrlTemplateSchema),
  extraction: responseExtractionSchema,
  minimum_interval_ms: durationMillisecondsSchema,
  maximum_interval_ms: durationMillisecondsSchema,
}).check(checkPollingSchedule);

const streamIncrementalOutputModeSchema = Schema.Literals(['text', 'array']);

const streamFormatSchema = Schema.Literals(['openai-chat', 'ai-sdk-ui', 'anthropic-messages']);

type StreamFormat = typeof streamFormatSchema.Type;

const streamFields = {
  kind: Schema.Literal('stream'),
  lifecycle: Schema.Literal('external'),
  request: httpRequestTemplateSchema,
  heartbeat_resets_application_idle: Schema.optional(Schema.Boolean),
};

const customStreamTransportSchema = Schema.Struct({
  ...streamFields,
  format: Schema.Literal('custom'),
  framing: Schema.Literals(['sse', 'jsonl']),
  event_name: Schema.optional(Schema.NonEmptyString),
  event_data_pointer: Schema.optional(jsonPointerSchema),
  terminal_pointer: jsonPointerSchema,
  terminal_values: Schema.Array(Schema.Json).check(Schema.isMinLength(1)),
  result_pointer: jsonPointerSchema,
  error_pointer: Schema.optional(jsonPointerSchema),
  trace_pointer: Schema.optional(jsonPointerSchema),
  incremental_output_pointer: Schema.optional(jsonPointerSchema),
  incremental_output_mode: Schema.optional(streamIncrementalOutputModeSchema),
}).check(
  Schema.makeFilter((stream) => {
    const context: Schema.FilterIssue[] = [];

    if (
      (stream.incremental_output_pointer === undefined) !==
      (stream.incremental_output_mode === undefined)
    ) {
      context.push({
        path: ['incremental_output_mode'],
        issue: 'must be provided together with incremental_output_pointer',
      });
    }

    return context;
  }),
);

const streamTransportSchema = Schema.Union([
  customStreamTransportSchema,
  Schema.Struct({ ...streamFields, format: streamFormatSchema }).check(
    Schema.makeFilter((stream) =>
      stream.request.body === undefined
        ? { path: ['request', 'body'], issue: 'A stream preset requires a request body.' }
        : undefined,
    ),
  ),
]);

/**
 * Triggers an async agent and waits for it to post an `attest.agent-completion` back. Attest sends
 * the request envelope as the trigger body, and the fetch templates resolve reference artifacts
 * (`{{artifact_id}}`) and trace references (`{{trace_ref}}`).
 */
const callbackTransportSchema = Schema.Struct({
  kind: Schema.Literal('callback'),
  lifecycle: Schema.Literal('external'),
  trigger: httpRequestTemplateSchema,
  idempotency_header: Schema.optional(Schema.NonEmptyString),
  artifact_fetch: Schema.optional(httpRequestTemplateSchema),
  trace_fetch: Schema.optional(httpRequestTemplateSchema),
  receiver: Schema.optional(
    Schema.Struct({
      // 0 binds an ephemeral port.
      listen_port: Schema.optional(
        safeIntegerSchema
          .check(Schema.isGreaterThanOrEqualTo(0))
          .check(Schema.isLessThanOrEqualTo(65_535)),
      ),
      // The base URL the agent is told to post to; defaults to the loopback listener.
      public_url: Schema.optional(httpUrlTemplateSchema),
    }),
  ),
}).check(
  Schema.makeFilter((callback) => {
    const context: Schema.FilterIssue[] = [];

    if (callback.trigger.method !== 'POST' && callback.trigger.method !== 'PUT') {
      context.push({
        path: ['trigger', 'method'],
        issue: 'must be POST or PUT',
      });
    }

    if (callback.trigger.body !== undefined) {
      context.push({
        path: ['trigger', 'body'],
        issue: 'must be omitted; attest sends the request envelope as the body',
      });
    }

    for (const field of ['artifact_fetch', 'trace_fetch'] as const) {
      if (callback[field] !== undefined && callback[field].method !== 'GET') {
        context.push({
          path: [field, 'method'],
          issue: 'must be GET',
        });
      }
    }

    return context;
  }),
);

/** Encodes every supported agent transport definition. */
const agentTransportSchema = Schema.Union([
  nativeForegroundTransportSchema,
  mappedCliTransportSchema,
  nativeBackgroundTransportSchema,
  jsonlBridgeTransportSchema,
  httpTransportSchema,
  pollingTransportSchema,
  streamTransportSchema,
  webSocketTransportSchema,
  callbackTransportSchema,
]);

type AgentTransport = typeof agentTransportSchema.Type;

type HttpRequestTemplate = typeof httpRequestTemplateSchema.Type;

type HttpHeaderValue = typeof httpHeaderValueSchema.Type;

type VercelSandbox = typeof vercelSandboxSchema.Type;

type Argv = typeof argvSchema.Type;

export {
  agentTransportSchema,
  argvSchema,
  httpRequestTemplateSchema,
  responseExtractionSchema,
  jsonlBridgeTransportSchema,
  streamFormatSchema,
  cliStdoutSchema,
  streamIncrementalOutputModeSchema,
  streamTransportSchema,
  vercelSandboxSchema,
  type AgentTransport,
  type Argv,
  type MappedCliMapping,
  type StreamFormat,
  type HttpRequestTemplate,
  type HttpHeaderValue,
  type VercelSandbox,
};
