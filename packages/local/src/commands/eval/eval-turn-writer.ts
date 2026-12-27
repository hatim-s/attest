import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import {
  AGENT_PROTOCOL,
  isAgentErrorResponse,
  isString,
  type AgentRequest,
  type InvocationErrorCode,
  type JsonValue,
  type TurnWriterInput,
} from '@attest/contracts';
import type { StoredStoryTurn } from '@attest/core';
import {
  AgentInvocationError,
  redactSecretJson,
  redactTransportText,
  toStoredDiagnostics,
  type InvocationResult,
} from '@attest/executor/invoke';
import { writeModelTurn, type CaseExecution } from '@attest/runtime';

import { redactInvocation } from '../agent/adapter/evidence-redaction.js';
import { providerCredentials } from '../agent/adapter/provider-credentials.js';
import { recoverOrdinary } from '../agent/adapter/lifecycle-cause.js';
import { resolveNativeAgent } from '../agent/adapter/resolve-native-agent.js';
import type { createEvalAgentInvocation } from './eval-agent-invocation.js';
import type { ResolvedEvalCaseInput } from './eval-resolver.js';

type GeneratedTurn = NonNullable<StoredStoryTurn['generated']>;

type WriterResult = {
  generated: GeneratedTurn;
  secrets: readonly string[];
} & (
  | { output: JsonValue }
  | { error: AgentInvocationError; evidence: Pick<CaseExecution, 'attempts' | 'diagnostics'> }
);

type WriterOptions = {
  writer: NonNullable<ResolvedEvalCaseInput['turnWriter']>;
  request: Pick<AgentRequest, 'run_id' | 'case_id'>;
  turnId: string;
  input: TurnWriterInput;
  timeoutMs: number;
  signal: AbortSignal;
  /** Values bound to the case's agents. A model writer's provider must not get them. */
  boundSecrets: readonly string[];
  secrets: readonly string[];
  sandboxArtifactSegment: string;
  workerDirectory?: string;
};

/**
 * Reads the values bound to a writer without starting it. An unresolvable binding yields none here;
 * the same failure is reported on the first turn that needs the writer.
 */
const resolveWriterSecrets = (writer: WriterOptions['writer'] | undefined, projectRoot: string) => {
  if (writer === undefined) return Effect.succeed<readonly string[]>([]);

  if ('model' in writer) return Effect.succeed<readonly string[]>(providerCredentials());

  return recoverOrdinary(
    Effect.map(
      resolveNativeAgent(writer.agent, projectRoot),
      ({ secrets }): readonly string[] => secrets,
    ),
    () => Effect.succeed([]),
  );
};

/** Dispatches the writer through the run's transport owner and redacts its durable receipt. */
const generateTurn = Effect.fn('generateTurn')(function* (
  invoke: Effect.Success<ReturnType<typeof createEvalAgentInvocation>>['invoke'],
  options: WriterOptions,
): Effect.fn.Return<WriterResult, Error> {
  const { writer, request, input, turnId, timeoutMs, signal } = options;
  const started = performance.now();
  const agent = 'agent' in writer ? writer.agent : undefined;
  const identity = 'model' in writer ? writer.model : writer.agent.id;
  const secrets = [...options.secrets];
  let usage: GeneratedTurn['usage'];

  const evidence = (status: GeneratedTurn['status']): GeneratedTurn => ({
    writer: agent ? { agent_id: identity } : { model: identity },
    instructions: redactTransportText(input.instructions, secrets),
    durationMs: performance.now() - started,
    status,
    usage,
  });

  // A failed writer leaves no agent invocation behind, so its own stderr and attempts explain the turn.
  const failure = (
    code: InvocationErrorCode,
    message: string,
    invocation?: InvocationResult,
  ): WriterResult => {
    const { attempts, diagnostics } = invocation
      ? redactInvocation(invocation, secrets)
      : { attempts: [], diagnostics: {} };

    return {
      generated: evidence('failed'),
      secrets,
      evidence: { attempts, diagnostics: toStoredDiagnostics(diagnostics) },
      error: new AgentInvocationError(
        code,
        redactTransportText(
          `Turn writer ${identity} failed for turn ${turnId}: ${message}`,
          secrets,
        ),
      ),
    };
  };

  let output: JsonValue;

  if ('model' in writer) {
    const result = yield* Effect.result(
      writeModelTurn(writer.model, input, {
        redact: (value) => redactSecretJson(value, options.boundSecrets),
        signal,
        timeoutMs,
      }),
    );

    if (Result.isFailure(result)) return failure(result.failure.code, result.failure.message);
    output = result.success.output;
    usage = result.success.usage;
  } else {
    const result = yield* invoke(
      { ...request, protocol: AGENT_PROTOCOL, input },
      {
        agent: writer.agent,
        attemptTimeoutMs: writer.agent.timeouts?.attempt_ms ?? timeoutMs,
        sandboxArtifactSegment: options.sandboxArtifactSegment,
        signal,
        workerDirectory: options.workerDirectory,
        writer: true,
      },
    );

    secrets.push(...result.secrets);
    const invocation = result.invocation;

    if (invocation.status === 'invocation_error')
      return failure(
        invocation.error.code,
        result.startupError?.message ?? invocation.error.message,
        invocation,
      );
    const report = invocation.report;

    if (report?.ok !== true)
      return failure('invalid_envelope', 'Writer returned an invalid response.', invocation);

    if (isAgentErrorResponse(report.value))
      return failure('invalid_envelope', report.value.error.message, invocation);
    output = report.value.output;
  }

  if (isString(output) && output.trim() === '')
    return failure('invalid_envelope', 'Writer returned a blank prompt.');

  return { generated: evidence('completed'), output, secrets };
});

export { generateTurn, resolveWriterSecrets, type WriterResult };
