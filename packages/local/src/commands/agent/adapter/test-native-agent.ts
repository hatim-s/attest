import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import { finishWithRelease } from '../../../internal/lifecycle-cause.js';
import {
  AGENT_PROTOCOL,
  type AgentRequest,
  type AgentResource,
  type JsonValue,
} from '@attest/contracts';
import {
  AgentInvocationError,
  redactTransportText,
  toStoredDiagnostics,
  type InvocationResult,
} from '@attest/executor/invoke';

import { LocalError } from '../../../errors/index.js';
import { validateNativeAgentResource } from '../authoring/resource-validation.js';
import {
  redactAgentRequest,
  redactInvocation,
  redactProbeValue,
  toStoredAttempt,
} from './evidence-redaction.js';
import {
  invocationOutcome,
  invokeResolvedAgent,
  startAgentRuntime,
  startupFailure,
} from './invoke-resolved-agent.js';
import { resolveNativeAgent } from './resolve-native-agent.js';
import type { NativeAgentTestOptions, ResolvedNativeAgent } from './types.js';

const CONNECTION_TEST_RUN_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';

const DEFAULT_TIMEOUT_MS = 60_000;

type NativeAgentConnectionResult = {
  agent_id: string;
  attempt_count: number;
  attempts: JsonValue;
  response: JsonValue;
  transport: AgentResource['transport']['kind'];
  warnings: JsonValue;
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

/** Copies redacted evidence into plain JSON without its absent fields. */
// BOUNDARY: Agent extensions are open, so the evidence is converted to JSON before it is printed.
const toJson = (value: unknown): JsonValue => redactProbeValue(value, []);

const invocationAttempts = (attempts: InvocationResult['attempts']): JsonValue =>
  attempts.map((attempt, index) => {
    const evidence: ConnectionAttemptEvidence = {
      attempt: index + 1,
      duration_ms: attempt.durationMs,
      status: attempt.status,
      diagnostics: toJson(toStoredDiagnostics(attempt.diagnostics)),
      warnings: toJson(attempt.warnings),
    };

    if (attempt.status === 'invocation_error') evidence.invocation_code = attempt.error.code;

    if (attempt.rawExcerpt !== undefined) evidence.raw_excerpt = toJson(attempt.rawExcerpt);

    return evidence;
  });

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
                  attemptTimeoutMs: options.agent.timeouts?.attempt_ms ?? DEFAULT_TIMEOUT_MS,
                  projectRoot: options.projectRoot,
                  sandboxArtifactSegment: 'connection-test',
                  signal: options.signal,
                }),
              ),
            );

            const release = yield* Effect.exit(
              runtime.kind === 'session' ? runtime.session.close() : Effect.void,
            );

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

    return yield* new LocalError(localCode, `Agent connection test failed: ${message}`, {
      hint:
        localCode === 'cancelled'
          ? 'Retry when cancellation is no longer required.'
          : 'Repair the agent mapping or transport and retry `attest agent test`.',
      details: toJson({
        attempt_count: invocation.attempts.length,
        attempts: invocationAttempts(invocation.attempts),
        diagnostics: execution.diagnostics,
        invocation_code: code,
        raw_excerpt: invocation.rawExcerpt,
      }),
    });
  }

  if (invocation.report === undefined || !invocation.report.ok) {
    return yield* new LocalError('internal_error', 'The adapter omitted its parse report.');
  }

  const { value: response, warnings } = invocation.report;

  yield* options.onExecution?.({
    ...execution,
    outcome: 'completed',
    response,
    trace: response.trace,
  }) ?? Effect.void;

  const result: NativeAgentConnectionResult = {
    agent_id: redactTransportText(options.agent.id, resolved.secrets),
    attempt_count: invocation.attempts.length,
    attempts: invocationAttempts(invocation.attempts),
    response: toJson(response),
    transport: options.agent.transport.kind,
    warnings: toJson(warnings),
  };

  options.onProgress?.(`Agent ${options.agent.id} completed.`);

  return result;
});

export { testNativeAgentConnection, type NativeAgentConnectionResult };
