import type { Mutable } from '../../shared/authored-object.js';
import { withCommandCleanup } from '../../shared/command-cleanup.js';
import * as Effect from 'effect/Effect';
import { isAbsolute, resolve } from 'node:path';

import {
  parseWithSchema,
  AGENT_RESOURCE_SCHEMA_ID,
  agentResourceSchema,
  tryOwned,
  type AgentResource,
  type CliWarning,
  type CommandRequest,
  type HttpRequestTemplate,
} from '@tasdiq/contracts';

import { LocalError, type CallerPath } from '../../../errors/index.js';
import { withAnchored, anchoredCall } from '../../../internal/open-anchored.js';
import { schemaIssueDiagnostics } from '../../../internal/schema-issue-diagnostics.js';
import { parseJsonText, readSourceText } from '../../../internal/source-text.js';
import { isLiteralTemplateValue } from '../../../internal/template-value.js';
import { isProjectPath } from '../../../project/project-path.js';
import { isInputPlaceholder } from '../curl-credentials.js';
import { findCurlBodyFilePath, parseCurlCommand, type CurlImportPreview } from '../curl-parser.js';
import { CURL_MAPPING_DIAGNOSTICS, CurlImportError } from '../curl-tokenizer.js';
import { validateAssembledAgent, validateNativeAgentResource } from './resource-validation.js';
import type { ReadInput } from './types.js';

const MAX_CURL_BYTES = 1024 * 1024;

const REMOTE_SOURCE = /^https?:\/\//u;

const MAX_REMOTE_JSON_BYTES = 1024 * 1024;

const REMOTE_JSON_TIMEOUT_MS = 10_000;

/** Fetches one bounded JSON document without following redirects or reflecting its URL. */
const readRemoteJson = Effect.fn('readRemoteJson')(function* (source: string, path: CallerPath) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REMOTE_JSON_TIMEOUT_MS);

  return yield* withCommandCleanup(
    Effect.gen(function* () {
      const response = yield* Effect.tryPromise({
        try: (signal) =>
          fetch(source, {
            redirect: 'manual',
            signal: AbortSignal.any([signal, controller.signal]),
          }),
        catch: (cause) =>
          new LocalError('cli_usage', 'Could not fetch the remote JSON source.', {
            path,
            hint: 'Use a reachable HTTP(S) JSON resource under 1 MiB.',
            cause,
          }),
      });

      if (response.body === null) {
        if (!response.ok)
          return yield* new LocalError('cli_usage', 'The remote JSON source returned an error.', {
            path,
            details: { http_status: response.status },
          });

        return '';
      }

      const reader = response.body.getReader();

      return yield* withCommandCleanup(
        Effect.gen(function* () {
          if (!response.ok)
            return yield* new LocalError('cli_usage', 'The remote JSON source returned an error.', {
              path,
              details: { http_status: response.status },
            });
          const chunks: Uint8Array[] = [];
          let bytes = 0;

          while (true) {
            const chunk = yield* Effect.tryPromise({
              try: () => reader.read(),
              catch: (cause) =>
                new LocalError('cli_usage', 'Could not fetch the remote JSON source.', {
                  path,
                  cause,
                }),
            });

            if (chunk.done) break;
            bytes += chunk.value.byteLength;

            if (bytes > MAX_REMOTE_JSON_BYTES)
              return yield* new LocalError(
                'cli_usage',
                'The remote JSON source exceeds the size limit.',
                {
                  path,
                  details: { maximum_bytes: MAX_REMOTE_JSON_BYTES },
                },
              );
            chunks.push(chunk.value);
          }

          return yield* Effect.try({
            try: () =>
              new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes)),
            catch: (cause) =>
              new LocalError('cli_usage', 'Could not fetch the remote JSON source.', {
                path,
                cause,
              }),
          });
        }),
        [
          Effect.tryPromise(() => reader.cancel()).pipe(
            Effect.interruptible,
            Effect.timeout('1 second'),
          ),
          Effect.sync(() => reader.releaseLock()),
        ],
      );
    }),
    [Effect.sync(() => clearTimeout(timer))],
  );
});

/** Imports one native agent resource without preserving its source bytes or literal secrets. */
const readImportedAgentResource = Effect.fn('readImportedAgentResource')(function* (
  source: string,
  agentId: string,
  name: string | undefined,
  workingDirectory: string,
  readStdin: ReadInput,
) {
  const text = REMOTE_SOURCE.test(source)
    ? yield* readRemoteJson(source, '/source')
    : yield* readSourceText(source, { path: '/source', readStdin, workingDirectory });

  const value = yield* parseJsonText(text, { path: '/source' });
  const parsed = parseWithSchema(agentResourceSchema, value);

  if (!parsed.ok) {
    return yield* new LocalError('cli_usage', 'Imported agent JSON does not match its schema.', {
      path: '/source',
      details: { diagnostics: schemaIssueDiagnostics(parsed.error.issues) },
    });
  }

  const resource = { ...parsed.value, id: agentId, name: name?.trim() || parsed.value.name };
  yield* validateNativeAgentResource(resource);

  return resource;
});

type CurlAgentImportRequest = Extract<
  CommandRequest,
  { command: 'agent.import'; source_type: 'curl' }
>;

/** Reads one bounded local/stdin cURL document without permitting remote source indirection. */
const readCurlDocument = Effect.fn('readCurlDocument')(function* (
  source: string,
  workingDirectory: string,
  readStdin: ReadInput,
) {
  if (REMOTE_SOURCE.test(source)) {
    return yield* new LocalError('cli_usage', 'Remote cURL sources are not supported.', {
      path: '/source',
      hint: 'Pass a local cURL file or `-` for stdin.',
    });
  }

  const text = yield* readSourceText(source, { path: '/source', readStdin, workingDirectory });

  if (Buffer.byteLength(text) > MAX_CURL_BYTES) {
    return yield* new LocalError('cli_usage', 'The cURL source exceeds the size limit.', {
      path: '/source',
      details: { maximum_bytes: MAX_CURL_BYTES },
    });
  }

  return text;
});

/** Reads one project-contained cURL data file through a no-follow bounded descriptor. */
const readCurlBodyFile = Effect.fn('readCurlBodyFile')(function* (
  path: string,
  projectRoot: string,
  maximumBytes: number,
) {
  const candidate = resolve(projectRoot, path);

  if (path.length === 0 || isAbsolute(path) || !isProjectPath(projectRoot, candidate))
    return yield* new LocalError('cli_usage', 'The cURL body file must be inside the project.', {
      path: '/source',
      details: { diagnostic: 'file_body_outside_project' },
    });

  return yield* withAnchored(candidate, { kind: 'file' as const, root: projectRoot }, (opened) =>
    Effect.gen(function* () {
      if (opened.identity.size > BigInt(maximumBytes))
        return yield* new LocalError('cli_usage', 'Could not safely read the cURL body file.', {
          path: '/source',
          details: { diagnostic: 'unsafe_file_body' },
        });
      const chunks: Buffer[] = [];
      let bytes = 0;

      for (;;) {
        const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, maximumBytes + 1 - bytes));

        const read = yield* anchoredCall('read', candidate, () =>
          opened.handle.read(chunk, 0, chunk.length, bytes),
        );

        if (read.bytesRead === 0) break;
        bytes += read.bytesRead;

        if (bytes > maximumBytes)
          return yield* new LocalError('cli_usage', 'Could not safely read the cURL body file.', {
            path: '/source',
            details: { diagnostic: 'unsafe_file_body' },
          });
        chunks.push(chunk.subarray(0, read.bytesRead));
      }

      return yield* Effect.try({
        try: () =>
          new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
            Buffer.concat(chunks, bytes),
          ),
        catch: (cause) =>
          new LocalError('cli_usage', 'Could not safely read the cURL body file.', {
            path: '/source',
            details: { diagnostic: 'unsafe_file_body' },
            cause,
          }),
      });
    }),
  ).pipe(
    Effect.mapError((cause) =>
      cause instanceof LocalError
        ? cause
        : new LocalError('cli_usage', 'Could not safely read the cURL body file.', {
            path: '/source',
            details: { diagnostic: 'unsafe_file_body' },
            cause,
          }),
    ),
  );
});

/** Maps known cURL parse failures while leaving unexpected exceptions as defects. */
const parseCurlInput = <A>(parse: () => A) =>
  tryOwned(
    CurlImportError,
    parse,
    (error) =>
      new LocalError('cli_usage', error.message, {
        path: error.diagnostics.some((code) => CURL_MAPPING_DIAGNOSTICS.has(code))
          ? '/placeholders'
          : '/source',
        hint:
          error.hint ??
          'Use literal HTTP request data and explicit environment-backed secret mappings.',
        details: { diagnostics: error.diagnostics },
      }),
  );

/** Standard request headers that never carry a credential, so naming them would only be noise. */
const ORDINARY_HEADERS: ReadonlySet<string> = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'cache-control',
  'content-type',
  'user-agent',
]);

/**
 * Names the captured header and query values that the agent file keeps as plain text. No name list
 * knows every credential, so the user gets to check the rest. Values stay out of the warning.
 */
const literalValueWarnings = (request: HttpRequestTemplate): CliWarning[] =>
  (
    [
      ['header', request.headers],
      ['query', request.query],
    ] as const
  ).flatMap(([kind, values]) => {
    const names = Object.entries(values ?? {}).flatMap(([name, value]) =>
      // Quoted, because a query name can hold a line break that would forge a line of the preview.
      isLiteralTemplateValue(value) &&
      !isInputPlaceholder(value) &&
      !(kind === 'header' && ORDINARY_HEADERS.has(name.toLowerCase()))
        ? [JSON.stringify(name)]
        : [],
    );

    return names.length === 0
      ? []
      : [
          {
            code: 'literal_values_saved',
            message: `The agent file keeps these ${kind} values as plain text: ${names.join(', ')}.`,
            hint: `If one is a secret, import again with \`--${kind}-env NAME=VARIABLE_NAME\`.`,
          },
        ];
  });

/** Converts one inert cURL request into a canonical direct or polling agent resource. */
const createImportedCurlAgentResource = Effect.fn('createImportedCurlAgentResource')(function* (
  request: CurlAgentImportRequest,
  source: string,
  projectRoot: string,
) {
  const bodyFilePath = yield* parseCurlInput(() => findCurlBodyFilePath(source));

  const bodyFile =
    bodyFilePath === undefined
      ? undefined
      : {
          path: bodyFilePath,
          text: yield* readCurlBodyFile(
            bodyFilePath,
            projectRoot,
            Math.min(request.limits?.request_bytes ?? MAX_CURL_BYTES, MAX_CURL_BYTES),
          ),
        };

  const curl = yield* parseCurlInput(() =>
    parseCurlCommand(source, {
      allowLiterals: request.allow_literals,
      bodyFile,
      bearerEnv: request.bearer_env,
      headerSecrets: request.header_env,
      querySecrets: request.query_env,
      placeholders: request.placeholders?.map((mapping) => ({
        targetPointer: mapping.target_pointer,
        inputPointer: mapping.input_pointer,
      })),
    }),
  );

  const transport =
    'stream_format' in request
      ? {
          kind: 'stream' as const,
          lifecycle: 'external' as const,
          format: request.stream_format,
          request: curl.request,
        }
      : !('polling' in request)
        ? {
            kind: 'http' as const,
            lifecycle: 'external' as const,
            response_mode: 'mapped' as const,
            request: curl.request,
            extraction: request.extraction,
          }
        : {
            kind: 'polling' as const,
            lifecycle: 'external' as const,
            submit: curl.request,
            extraction: request.extraction,
            ...request.polling,
          };

  const candidate: Mutable<AgentResource> = {
    schema: AGENT_RESOURCE_SCHEMA_ID,
    id: request.agent_id,
    name: request.name?.trim() || request.agent_id,
    transport,
  };

  if (request.timeouts !== undefined) candidate.timeouts = request.timeouts;

  if (request.retry !== undefined) candidate.retry = request.retry;

  if (request.limits !== undefined) candidate.limits = request.limits;

  const headerNames = Object.keys(request.header_env ?? {});

  if (request.bearer_env !== undefined) headerNames.push('Authorization');
  const queryNames = Object.keys(request.query_env ?? {});

  if (headerNames.length + queryNames.length > 0) {
    const redaction: Mutable<NonNullable<AgentResource['redaction']>> = {};

    if (headerNames.length > 0) redaction.headers = headerNames;

    if (request.query_env !== undefined) redaction.query = queryNames;
    candidate.redaction = redaction;
  }

  const agent = yield* validateAssembledAgent(
    candidate,
    'The cURL mapping does not match the agent schema.',
    '/source',
  );

  return {
    agent,
    preview: curl.preview,
    warnings: literalValueWarnings(curl.request),
  } satisfies {
    agent: AgentResource;
    preview: CurlImportPreview;
    warnings: readonly CliWarning[];
  };
});

export { createImportedCurlAgentResource, readCurlDocument, readImportedAgentResource };
