import * as Cause from 'effect/Cause';
import * as Exit from 'effect/Exit';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { isDeepStrictEqual } from 'node:util';
import { finishWithRelease } from '../../../internal/lifecycle-cause.js';
import {
  AGENT_PROTOCOL,
  isJsonObject,
  isPermanentInvocationError,
  isString,
  parseWithSchemaSync,
  resolveJsonPointer,
  toJsonPointer,
  type AgentRequest,
  type AgentResponse,
  type ContractWarning,
  type AgentResource,
  type InvocationErrorCode,
  type JsonValue,
  type RawExcerpt,
} from '@attest/contracts';
import {
  AgentInvocationError,
  keepCompletedReply,
  resolveTimeouts,
  redactTransportText,
  toStoredDiagnostics,
  type InvocationResult,
} from '@attest/executor/invoke';

import { LocalError } from '../../../errors/index.js';
import {
  agentTestCommand,
  caseInputMappingWarning,
  findTextField,
  missingInputField,
} from '../authoring/case-input-mapping.js';
import { validateNativeAgentResource } from '../authoring/resource-validation.js';
import { shellWord } from '../../shared/shell-word.js';
import {
  redactAgentRequest,
  redactInvocation,
  redactProbeValue,
  toStoredAttempt,
} from './evidence-redaction.js';
import {
  invocationOutcome,
  invokeResolvedAgent,
  recoverCompletedProcessInvocation,
  startAgentRuntime,
  startupFailure,
} from './invoke-resolved-agent.js';
import { resolveNativeAgent } from './resolve-native-agent.js';
import type { NativeAgentTestOptions, ResolvedNativeAgent } from './types.js';

const CONNECTION_TEST_RUN_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';

type ConnectionWarning =
  ContractWarning | { code: 'unmapped_input'; path: string; message: string };

type ConnectionResponse = Record<string, JsonValue> &
  ({ output: JsonValue; error?: never } | { error: { message: string }; output?: never });

type NativeAgentConnectionResult = {
  agent_id: string;
  attempt_count: number;
  attempts: JsonValue;
  response: ConnectionResponse;
  transport: AgentResource['transport']['kind'];
  warnings: ConnectionWarning[];
};

type SnakeCase<Name extends string> = Name extends `${infer First}${infer Rest}`
  ? `${First extends Lowercase<First> ? First : `_${Lowercase<First>}`}${SnakeCase<Rest>}`
  : Name;

type ConnectionAttemptEvidence = {
  attempt: number;
  duration_ms: number;
  status: InvocationResult['status'];
  diagnostics: JsonValue;
  warnings: JsonValue;
  invocation_code?: string;
  raw_excerpt?: JsonValue;
};

/** Copies redacted evidence into plain JSON without its absent fields. */
// BOUNDARY: Agent extensions are open, so the evidence is converted to JSON before it is printed.
const toJson = (value: unknown): JsonValue => redactProbeValue(value, []);

type StoredDiagnostics = ReturnType<typeof toStoredDiagnostics>;

/** Stored records keep camelCase names. A command result uses snake_case for the same fields. */
const diagnosticsResult = (diagnostics: InvocationResult['diagnostics']): JsonValue => {
  const stored = toStoredDiagnostics(diagnostics);

  const result = {
    stderr_excerpt: stored.stderrExcerpt,
    exit_code: stored.exitCode,
    http_status: stored.httpStatus,
    remote_job_id: stored.remoteJobId,
    unreaped_process_ids: stored.unreapedProcessIds,
    sandbox_error: stored.sandboxError,
    sandbox_cleanup_confirmed: stored.sandboxCleanupConfirmed,
    sandbox_completion_confirmed: stored.sandboxCompletionConfirmed,
    lifecycle_error: stored.lifecycleError,
  } satisfies Record<SnakeCase<keyof StoredDiagnostics>, JsonValue | undefined>;

  return toJson(result);
};

const invocationAttempts = (attempts: InvocationResult['attempts']): JsonValue =>
  attempts.map((attempt, index) => {
    const evidence: ConnectionAttemptEvidence = {
      attempt: index + 1,
      duration_ms: attempt.durationMs,
      status: attempt.status,
      diagnostics: diagnosticsResult(attempt.diagnostics),
      warnings: toJson(attempt.warnings),
    };

    if (attempt.status === 'invocation_error') evidence.invocation_code = attempt.error.code;

    if (attempt.rawExcerpt !== undefined) evidence.raw_excerpt = toJson(attempt.rawExcerpt);

    return evidence;
  });

/** Copies a redacted response into plain JSON and keeps its outcome fields typed for display. */
const probeResponse = (response: AgentResponse): ConnectionResponse => {
  const copied = toJson(response);
  const { output, error, ...fields } = isJsonObject(copied) ? copied : {};

  if ('output' in response) return { ...fields, output: output ?? null };

  const errorFields = isJsonObject(error) ? error : {};

  return {
    ...fields,
    error: {
      ...errorFields,
      message: response.error.message,
    },
  };
};

type ForegroundTransport = Extract<
  AgentResource['transport'],
  { kind: 'native_cli' | 'mapped_cli' }
>;

/** Says where a command started, because a wrong folder is why most commands cannot start. */
const startFolderHint = ({ cwd }: ForegroundTransport): string => {
  if (cwd === undefined)
    return 'The agent started in the project folder. Check that the command and its files exist there, or pass --cwd <folder>.';

  return isString(cwd)
    ? `The agent started in the folder ${JSON.stringify(cwd)} of the project. Check that the command and its files exist there, or pass another --cwd.`
    : 'The agent started in a new empty folder. If it reads project files, add it again without --fresh-cwd.';
};

/** Field names that agents give to their answer. */
const REPLY_FIELD = /^(?:answer|content|message|output|reply|response|result|text)$/iu;

/** Reads the reply from its excerpt. A long reply is cut there and is no JSON any more. */
const readReply = (excerpt: RawExcerpt | undefined): JsonValue | undefined => {
  if (excerpt === undefined || excerpt.truncated) return undefined;

  try {
    return parseWithSchemaSync(Schema.Json, JSON.parse(excerpt.text));
  } catch {
    return undefined;
  }
};

/** The pointer that `--response-pointer` sets, and how a person passes that flag again. */
const responsePointer = (
  transport: AgentResource['transport'],
): { pointer: string | undefined; again: 'Add' | 'Import' } | undefined => {
  switch (transport.kind) {
    case 'http':
      return transport.response_mode === 'attest_envelope'
        ? undefined
        : { pointer: transport.extraction.result_pointer, again: 'Import' };
    case 'polling':
      return { pointer: transport.extraction.result_pointer, again: 'Import' };
    case 'mapped_cli':
      return transport.stdout === 'json'
        ? { pointer: transport.extraction?.result_pointer, again: 'Add' }
        : undefined;
    case 'background_cli':
      return { pointer: transport.extraction.result_pointer, again: 'Add' };
    case 'websocket':
      return { pointer: transport.result_pointer, again: 'Add' };
    case 'stream':
      return transport.format === 'custom'
        ? { pointer: transport.result_pointer, again: 'Add' }
        : undefined;
    default:
      return undefined;
  }
};

/** Whether this is the reply that holds the answer. A polling agent sends others before it. */
const isFinalReply = (transport: AgentResource['transport'], reply: JsonValue): boolean => {
  if (transport.kind !== 'polling') return true;
  const status = resolveJsonPointer(reply, transport.status_pointer);

  return (
    status.found && transport.success_values.some((value) => isDeepStrictEqual(value, status.value))
  );
};

/** Names the flag that reads another field of the reply, with a field that the reply has. */
const replyHint = (
  transport: AgentResource['transport'],
  excerpt: RawExcerpt | undefined,
): string => {
  const read = responsePointer(transport);

  if (read === undefined)
    return 'Compare the reply with what the agent definition reads from it, and replace the definition with `--replace`.';

  const { again, pointer = '' } = read;
  const reply = readReply(excerpt);

  if (
    reply !== undefined &&
    isFinalReply(transport, reply) &&
    !resolveJsonPointer(reply, pointer).found
  ) {
    const field = findTextField(reply, REPLY_FIELD) ?? findTextField(reply, /^/u) ?? [];

    return `${again} it again with \`--response-pointer ${shellWord(toJsonPointer(field))} --replace\`.`;
  }

  return `Check what the agent replies. To read the answer from another field, ${again.toLowerCase()} it again with \`--response-pointer <field> --replace\`, such as \`--response-pointer /data/reply --replace\`.`;
};

/** Names the next step after a failed test: the field to send, or the part of the agent to repair. */
const testFailureHint = (
  agent: AgentResource,
  input: JsonValue,
  { code, rawExcerpt }: { code: InvocationErrorCode; rawExcerpt?: RawExcerpt },
): string => {
  const { transport } = agent;
  const field = missingInputField(agent, input);
  const command = agentTestCommand(agent);

  if (code === 'missing_credentials') return `Run \`${command}\` again after that.`;

  if (field !== undefined) return `The agent reads the field \`${field}\`. Run \`${command}\`.`;

  const isForeground = transport.kind === 'native_cli' || transport.kind === 'mapped_cli';

  switch (code) {
    case 'spawn_failed':
    case 'nonzero_exit':
      return isForeground && transport.sandbox === undefined
        ? startFolderHint(transport)
        : `Repair the command, then run \`${command}\`.`;
    case 'timeout':
      return 'Check that the agent replies and then stops, or replace it with a longer timeout.';
    case 'network':
      return `When the agent is reachable, run \`${command}\`.`;
    case 'http_status':
      return 'Check the URL, method, headers and body that the agent definition sends.';
    case 'input_mapping_failed':
      return `Send the input fields that the agent definition reads: run \`${command}\`.`;
    case 'invalid_envelope':
      return transport.kind === 'http' && transport.response_mode === 'attest_envelope'
        ? 'Reply in the Attest agent protocol, or use `attest agent import` for an API with a reply of its own.'
        : replyHint(transport, rawExcerpt);
    default:
      return `Repair the agent, then run \`${command}\`.`;
  }
};

/** Calls the agent once and returns only the redacted result, so no caller can use the raw one. */
const invokeRedacted = Effect.fn('invokeRedacted')(function* (
  options: NativeAgentTestOptions,
  resolved: ResolvedNativeAgent,
  request: AgentRequest,
) {
  const managedStartupStarted = performance.now();

  const invocation = yield* Effect.catchCause(
    Effect.scoped(
      Effect.gen(function* () {
        const runtime = yield* startAgentRuntime(resolved, options.signal);

        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const primary = yield* Effect.exit(
              restore(
                invokeResolvedAgent(runtime, request, {
                  agent: options.agent,
                  attemptTimeoutMs: resolveTimeouts(options.agent.timeouts).attemptMs,
                  projectRoot: options.projectRoot,
                  sandboxArtifactSegment: 'connection-test',
                  signal: options.signal,
                }),
              ),
            );

            const release = yield* Effect.exit(
              runtime.kind === 'session' ? runtime.session.close() : Effect.void,
            );

            if (
              Exit.isSuccess(primary) &&
              primary.value.status === 'ok' &&
              Exit.isFailure(release)
            ) {
              const [reason] = release.cause.reasons;

              if (
                release.cause.reasons.length === 1 &&
                reason !== undefined &&
                Cause.isFailReason(reason)
              ) {
                if (resolved.kind === 'callback') {
                  const completed = keepCompletedReply(
                    primary.value,
                    'The callback reply was kept. The receiver may still be listening.',
                  );

                  if (completed !== undefined) return completed;
                }

                const recovered = recoverCompletedProcessInvocation(reason.error);

                if (recovered !== undefined) return recovered.result;
              }
            }

            return yield* finishWithRelease(primary, [release]);
          }),
        );
      }),
    ),
    (cause) => {
      // Base projected the first ordinary failure even when session close also failed.
      const reason = cause.reasons[0];

      const error =
        !Cause.hasDies(cause) &&
        !Cause.hasInterrupts(cause) &&
        reason !== undefined &&
        Cause.isFailReason(reason)
          ? reason.error
          : undefined;

      const managedSession =
        resolved.kind === 'background' ||
        resolved.kind === 'jsonl_bridge' ||
        resolved.kind === 'websocket';

      return error instanceof AgentInvocationError && managedSession
        ? Effect.succeed(startupFailure(error, performance.now() - managedStartupStarted))
        : Effect.failCause(cause);
    },
  );

  return redactInvocation(invocation, resolved.secrets);
});

/** Tests one agent and returns only bounded, redacted evidence. */
const testNativeAgentConnection = Effect.fn('testNativeAgentConnection')(function* (
  options: NativeAgentTestOptions,
) {
  yield* validateNativeAgentResource(options.agent);
  options.onProgress?.(`Testing agent ${options.agent.id}...`);

  const resolved = yield* resolveNativeAgent(options.agent, options.projectRoot).pipe(
    Effect.mapError((error) =>
      error instanceof AgentInvocationError
        ? new LocalError('invocation_failed', `Agent test failed: ${error.message}`, {
            hint: testFailureHint(options.agent, options.input, { code: error.code }),
            retryable: false,
            details: { invocation_code: error.code },
            cause: error,
          })
        : error,
    ),
  );

  const request: AgentRequest = {
    protocol: AGENT_PROTOCOL,
    run_id: options.runId ?? CONNECTION_TEST_RUN_ID,
    case_id: 'connection-test',
    input: options.input,
  };

  if (
    resolved.kind === 'vercel_sandbox' &&
    (resolved.sandbox.artifacts?.length ?? 0) > 0 &&
    resolved.sandbox.artifact_directory === undefined
  ) {
    return yield* new LocalError(
      'project_invalid',
      'Sandbox artifacts require artifact_directory outside an eval worker.',
      { path: `/agents/${options.agent.id}/transport/sandbox/artifact_directory` },
    );
  }

  const startedAt = new Date().toISOString();
  const invocation = yield* invokeRedacted(options, resolved, request);

  const execution = {
    attempts: invocation.attempts.map(toStoredAttempt),
    caseId: request.case_id,
    diagnostics: toStoredDiagnostics(invocation.diagnostics),
    durationMs: invocation.durationMs,
    expectedMetrics: [],
    request: redactAgentRequest(request, resolved.secrets),
    startedAt,
    suiteName: `agent:${options.agent.id}`,
    warnings: invocation.warnings,
  };

  if (invocation.status === 'invocation_error') {
    const { code, message } = invocation.error;
    const localCode = code === 'cancelled' ? 'cancelled' : 'invocation_failed';
    yield* options.onExecution?.({
      ...execution,
      errorCode: code,
      errorMessage: message,
      outcome: invocationOutcome(invocation),
    }) ?? Effect.void;

    return yield* new LocalError(localCode, `Agent test failed: ${message}`, {
      hint:
        localCode === 'cancelled'
          ? 'Retry when cancellation is no longer required.'
          : redactTransportText(
              testFailureHint(options.agent, options.input, {
                code,
                rawExcerpt: invocation.rawExcerpt,
              }),
              resolved.secrets,
            ),
      retryable: isPermanentInvocationError(invocation.error.code)
        ? false
        : invocation.error.retryable,
      details: toJson({
        attempt_count: invocation.attempts.length,
        attempts: invocationAttempts(invocation.attempts),
        diagnostics: diagnosticsResult(invocation.diagnostics),
        invocation_code: code,
        raw_excerpt: invocation.rawExcerpt,
      }),
    });
  }

  if (invocation.report === undefined || !invocation.report.ok) {
    return yield* new LocalError('internal_error', 'The adapter omitted its parse report.');
  }

  const { value: response } = invocation.report;

  yield* options.onExecution?.({
    ...execution,
    outcome: 'completed',
    response,
    trace: response.trace,
  }) ?? Effect.void;

  const warnings: ConnectionWarning[] = [...invocation.warnings];

  const mappingWarning = caseInputMappingWarning(options.agent.transport);

  if (mappingWarning !== undefined)
    warnings.push({ code: 'unmapped_input', path: '/transport', message: mappingWarning });

  const result: NativeAgentConnectionResult = {
    agent_id: redactTransportText(options.agent.id, resolved.secrets),
    attempt_count: invocation.attempts.length,
    attempts: invocationAttempts(invocation.attempts),
    response: probeResponse(response),
    transport: options.agent.transport.kind,
    warnings,
  };

  options.onProgress?.(`Agent ${options.agent.id} completed.`);

  return result;
});

export { testNativeAgentConnection, type NativeAgentConnectionResult };
