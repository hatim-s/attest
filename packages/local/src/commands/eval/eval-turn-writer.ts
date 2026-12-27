import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import {
  AGENT_PROTOCOL,
  isAgentErrorResponse,
  isString,
  type AgentRequest,
  type ContractWarning,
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

import { redactInvocation, redactWarnings } from '../agent/adapter/evidence-redaction.js';
import type { createEvalAgentInvocation } from './eval-agent-invocation.js';
import type { ResolvedEvalCaseInput } from './eval-resolver.js';

type GeneratedTurn = NonNullable<StoredStoryTurn['generated']>;

type WriterResult = {
  generated: GeneratedTurn;
  secrets: readonly string[];
  warnings: readonly ContractWarning[];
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
  let warnings: ContractWarning[] = [];

  const evidence = (): GeneratedTurn => ({
    writer: agent ? { agent_id: identity } : { model: identity },
    instructions: redactTransportText(input.instructions, secrets),
    duration_ms: performance.now() - started,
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
      generated: evidence(),
      secrets,
      warnings,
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
      writeModelTurn({
        model: writer.model,
        input,
        redact: (value) => redactSecretJson(value, options.boundSecrets),
        signal,
        timeoutMs,
      }),
    );

    if (Result.isFailure(result)) return failure(result.failure.code, result.failure.message);
    output = result.success.output;
    const tokens = result.success.usage;

    if (tokens !== undefined) {
      usage = { input_tokens: tokens.inputTokens, output_tokens: tokens.outputTokens };
    }
  } else {
    const result = yield* invoke(
      { ...request, protocol: AGENT_PROTOCOL, input },
      {
        agent: writer.agent,
        attemptTimeoutMs: writer.agent.timeouts?.attempt_ms ?? timeoutMs,
        sandboxArtifactSegment: options.sandboxArtifactSegment,
        signal,
        workerDirectory: options.workerDirectory,
        role: 'writer',
      },
    );

    secrets.push(...result.secrets);
    const invocation = result.invocation;
    warnings = redactWarnings(invocation.warnings, secrets);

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

  return { generated: evidence(), output, secrets, warnings };
});

export { generateTurn, type WriterResult };
