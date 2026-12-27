import * as Cause from 'effect/Cause';
import * as Exit from 'effect/Exit';
import * as Effect from 'effect/Effect';
import { finishWithRelease } from '../../../internal/lifecycle-cause.js';
import {
  AGENT_PROTOCOL,
  isJsonObject,
  type AgentRequest,
  type AgentResponse,
  type ContractWarning,
  type AgentResource,
  type JsonValue,
} from '@attest/contracts';
import {
  AgentInvocationError,
  resolveTimeouts,
  redactTransportText,
  type InvocationResult,
} from '@attest/executor/invoke';

import { LocalError } from '../../../errors/index.js';
import { caseInputMappingWarning } from '../authoring/case-input-mapping.js';
import { validateNativeAgentResource } from '../authoring/resource-validation.js';
import {
  redactAgentRequest,
  redactAgentResponse,
  redactInvocationDiagnostics,
  redactProbeValue,
  redactStoredAttempt,
  redactTrace,
  redactWarnings,
} from './evidence-redaction.js';
import {
  invocationOutcome,
  invokeResolvedAgent,
  recoverCompletedProcessInvocation,
  startAgentRuntime,
  startupFailure,
} from './invoke-resolved-agent.js';
import { resolveNativeAgent } from './resolve-native-agent.js';
import type { NativeAgentTestOptions } from './types.js';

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

type ConnectionAttemptEvidence = {
  attempt: number;
  duration_ms: number;
  status: InvocationResult['status'];
  diagnostics: JsonValue;
  warnings: JsonValue;
  invocation_code?: string;
  raw_excerpt?: JsonValue;
};

/** Stored records keep camelCase names. A command result uses snake_case for the same fields. */
const diagnosticsResult = (
  diagnostics: InvocationResult['diagnostics'],
): Record<string, JsonValue> => {
  const redacted = redactProbeValue(diagnostics, []);

  return Object.fromEntries(
    Object.entries(isJsonObject(redacted) ? redacted : {}).map(([name, value]) => [
      name.replaceAll(/[A-Z]/gu, (letter) => `_${letter.toLowerCase()}`),
      value,
    ]),
  );
};

const invocationAttempts = (attempts: InvocationResult['attempts']): JsonValue =>
  attempts.map((attempt, index) => {
    const evidence: ConnectionAttemptEvidence = {
      attempt: index + 1,
      duration_ms: attempt.durationMs,
      status: attempt.status,
      diagnostics: diagnosticsResult(attempt.diagnostics),
      warnings: redactProbeValue(attempt.warnings, []),
    };

    if (attempt.status === 'invocation_error') evidence.invocation_code = attempt.error.code;

    if (attempt.rawExcerpt !== undefined)
      evidence.raw_excerpt = redactProbeValue(attempt.rawExcerpt, []);

    return evidence;
  });

/** Redacts the full probe document and keeps its outcome fields typed for display. */
const probeResponse = (response: AgentResponse, secrets: readonly string[]): ConnectionResponse => {
  const redacted = redactProbeValue(response, secrets);
  const { output, error, ...fields } = isJsonObject(redacted) ? redacted : {};

  if ('output' in response) return { ...fields, output: output ?? null };

  const errorFields = isJsonObject(error) ? error : {};

  return {
    ...fields,
    error: {
      ...errorFields,
      message: redactTransportText(response.error.message, secrets),
    },
  };
};

/** Explains the foreground working directory when a probe fails. */
const probeFailureHint = (transport: AgentResource['transport']): string => {
  if (transport.kind === 'native_cli' && transport.sandbox === undefined) {
    return transport.cwd === undefined
      ? 'The agent ran in a fresh temporary directory. If it reads project files, set --cwd . when adding the agent.'
      : `The agent's working directory was project directory ${JSON.stringify(transport.cwd)}.`;
  }

  return 'Repair the agent mapping or transport and retry `attest agent test`.';
};

/** Runs one supported adapter probe and returns only bounded, redacted evidence. */
const testNativeAgentConnection = Effect.fn('testNativeAgentConnection')(function* (
  options: NativeAgentTestOptions,
) {
  yield* validateNativeAgentResource(options.agent);
  options.onProgress?.(`Testing agent ${options.agent.id}...`);

  const resolved = yield* resolveNativeAgent(options.agent, options.projectRoot);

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
      {
        details: {
          agent_id: options.agent.id,
          field: '/transport/sandbox/artifact_directory',
        },
      },
    );
  }

  const startedAt = new Date().toISOString();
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

  if (invocation.status === 'invocation_error') {
    const code = invocation.error.code === 'cancelled' ? 'cancelled' : 'invocation_failed';
    yield* options.onExecution?.({
      attempts: invocation.attempts.map((attempt) =>
        redactStoredAttempt(attempt, resolved.secrets),
      ),
      caseId: request.case_id,
      diagnostics: redactInvocationDiagnostics(invocation.diagnostics, resolved.secrets),
      durationMs: invocation.durationMs,
      errorCode: invocation.error.code,
      errorMessage: redactTransportText(invocation.error.message, resolved.secrets),
      expectedMetrics: [],
      outcome: invocationOutcome(invocation),
      request: redactAgentRequest(request, resolved.secrets),
      startedAt,
      suiteName: `agent:${options.agent.id}`,
      warnings: redactWarnings(invocation.warnings, resolved.secrets),
    }) ?? Effect.void;

    return yield* new LocalError(
      code,
      `Agent connection test failed: ${redactTransportText(invocation.error.message, resolved.secrets)}`,
      {
        hint:
          code === 'cancelled'
            ? 'Retry when cancellation is no longer required.'
            : redactTransportText(probeFailureHint(options.agent.transport), resolved.secrets),
        retryable: invocation.error.retryable,
        details: redactProbeValue(
          {
            attempt_count: invocation.attempts.length,
            attempts: invocationAttempts(invocation.attempts),
            diagnostics: diagnosticsResult(invocation.diagnostics),
            invocation_code: invocation.error.code,
            raw_excerpt: invocation.rawExcerpt,
          },
          resolved.secrets,
        ),
      },
    );
  }

  if (invocation.report === undefined || !invocation.report.ok) {
    return yield* new LocalError('internal_error', 'The adapter omitted its parse report.');
  }

  yield* options.onExecution?.({
    attempts: invocation.attempts.map((attempt) => redactStoredAttempt(attempt, resolved.secrets)),
    caseId: request.case_id,
    diagnostics: redactInvocationDiagnostics(invocation.diagnostics, resolved.secrets),
    durationMs: invocation.durationMs,
    expectedMetrics: [],
    outcome: 'completed',
    request: redactAgentRequest(request, resolved.secrets),
    response: redactAgentResponse(invocation.report.value, resolved.secrets),
    startedAt,
    suiteName: `agent:${options.agent.id}`,
    trace:
      invocation.report.value.trace === undefined
        ? undefined
        : redactTrace(invocation.report.value.trace, resolved.secrets),
    warnings: redactWarnings(invocation.warnings, resolved.secrets),
  }) ?? Effect.void;

  const warnings: ConnectionWarning[] = redactWarnings(invocation.warnings, resolved.secrets).map(
    (warning) => ({
      ...warning,
      path: redactTransportText(warning.path, resolved.secrets),
    }),
  );

  const mappingWarning = caseInputMappingWarning(options.agent.transport);

  if (mappingWarning !== undefined)
    warnings.push({ code: 'unmapped_input', path: '/transport', message: mappingWarning });

  const result: NativeAgentConnectionResult = {
    agent_id: redactTransportText(options.agent.id, resolved.secrets),
    attempt_count: invocation.attempts.length,
    attempts: redactProbeValue(invocationAttempts(invocation.attempts), resolved.secrets),
    response: probeResponse(invocation.report.value, resolved.secrets),
    transport: options.agent.transport.kind,
    warnings,
  };

  options.onProgress?.(`Agent ${options.agent.id} completed.`);

  return result;
});

export { testNativeAgentConnection, type NativeAgentConnectionResult };
