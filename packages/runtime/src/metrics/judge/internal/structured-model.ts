import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Result from 'effect/Result';
import { ownOperation, metricFailure } from '../../internal/operation.js';
import type * as Schema from 'effect/Schema';
import { parseWithSchema } from '@attest/contracts';
import type { AnyTextAdapter } from '@tanstack/ai';
import type { AnthropicChatModel } from '@tanstack/ai-anthropic';
import type { OpenAIChatModel } from '@tanstack/ai-openai';

import type { JsonValue } from '@attest/contracts';

import {
  AttestMetricError,
  MetricOperationError,
  type AttestMetricErrorCode,
} from '../../errors.js';
import { abortReasonOf, composeAbortSignal } from '../../internal/abort-signal.js';
import type { JudgeCallOptions } from '../judge-client.js';
import type { JudgeAttempt, JudgeRecord, JudgeUsage } from '../judge-outcome-schema.js';
import {
  executeStructuredChat,
  loadJudgeSdk,
  structuredOutputSchema,
  type JudgeAttemptObservation,
  type StructuredChatExecutor,
} from './structured-output.js';
import { JUDGE_REQUEST_PARAMS, MAXIMUM_STRUCTURED_OUTPUT_ATTEMPTS } from '../rubric-prompt.js';

/** Supplies optional explicit credentials while leaving undefined keys to provider environment detection. */
type StructuredModelOptions = {
  anthropicApiKey?: string;
  openaiApiKey?: string;
  /** Replaces the SDK chat call so scoring can be exercised without provider network access. */
  executeChat?: StructuredChatExecutor;
};

/** Represents the only provider prefixes supported by the installed TanStack adapter set. */
type ParsedModel = { provider: 'anthropic' | 'openai'; model: string };

/** Everything one scoring loop needs; the adapter is already bound to the parsed model. */
type ModelPrompt = { model: string; system: string; user: string };

type ModelCall<S> = {
  prompt: ModelPrompt;
  responseSchema: S;
  callOptions: JudgeCallOptions;
};

type StructuredRequest<S> = ModelCall<S> & {
  adapter: AnyTextAdapter;
  executeChat: StructuredChatExecutor;
};

/** Parses the spec's provider/model identifier and rejects unsupported prefixes with a stable error code. */
const parseModel = (qualifiedModel: string): ParsedModel => {
  const separatorIndex = qualifiedModel.indexOf('/');

  if (separatorIndex <= 0 || separatorIndex === qualifiedModel.length - 1) {
    throw new AttestMetricError(
      'judge_provider_error',
      `Judge model "${qualifiedModel}" must use provider/model form, for example anthropic/claude-sonnet-5.`,
    );
  }

  const provider = qualifiedModel.slice(0, separatorIndex);
  const model = qualifiedModel.slice(separatorIndex + 1);

  if (provider !== 'anthropic' && provider !== 'openai') {
    throw new AttestMetricError(
      'judge_provider_error',
      `Judge provider "${provider}" is unsupported; configure an anthropic/* or openai/* model.`,
    );
  }

  return { provider, model };
};

/** Names the variable to set. The SDK's own message goes through a generic wrapper and is lost. */
const requireApiKey = (name: 'ANTHROPIC_API_KEY' | 'OPENAI_API_KEY'): void => {
  if (process.env[name] === undefined || process.env[name] === '')
    throw new AttestMetricError('judge_provider_error', `${name} is not set.`);
};

/**
 * Loads only the parsed provider's SDK and returns its adapter constructor, so load failures stay
 * apart from construction failures. API keys never reach prompts, records, errors, or logging.
 */
const loadAdapterFactory = async (
  parsedModel: ParsedModel,
  options: StructuredModelOptions,
): Promise<() => AnyTextAdapter> => {
  if (parsedModel.provider === 'anthropic') {
    const { anthropicText, createAnthropicChat } = await import('@tanstack/ai-anthropic');

    // SDK model unions age faster than provider APIs; runtime provider failures retain their judge record.
    // SAFETY: The provider prefix was validated above; the SDK sends this model identifier to Anthropic, which resolves supported identifiers at request time.
    const model = parsedModel.model as AnthropicChatModel;

    return () => {
      if (options.anthropicApiKey !== undefined)
        return createAnthropicChat(model, options.anthropicApiKey);
      requireApiKey('ANTHROPIC_API_KEY');

      return anthropicText(model);
    };
  }

  const { createOpenaiChat, openaiText } = await import('@tanstack/ai-openai');

  // SAFETY: The provider prefix was validated above; the SDK sends this model identifier to OpenAI, which resolves supported identifiers at request time.
  const model = parsedModel.model as OpenAIChatModel;

  return () => {
    if (options.openaiApiKey !== undefined) return createOpenaiChat(model, options.openaiApiKey);
    requireApiKey('OPENAI_API_KEY');

    return openaiText(model);
  };
};

/** Sums token usage across attempts, staying undefined when no attempt reported any. */
const totalUsage = (attempts: readonly JudgeAttempt[]): JudgeUsage | undefined => {
  let total: Required<JudgeUsage> | undefined;

  for (const { usage } of attempts) {
    if (usage === undefined) {
      continue;
    }

    total ??= { inputTokens: 0, outputTokens: 0 };
    total = {
      inputTokens: total.inputTokens + (usage.inputTokens ?? 0),
      outputTokens: total.outputTokens + (usage.outputTokens ?? 0),
    };
  }

  return total;
};

/** Builds persisted call evidence without provider credentials or SDK-specific objects. */
const buildJudgeRecord = (prompt: ModelPrompt, attempts: JudgeAttempt[]): JudgeRecord => {
  return {
    request: {
      model: prompt.model,
      system: prompt.system,
      user: prompt.user,
      params: JUDGE_REQUEST_PARAMS,
    },
    rawResponse: attempts.at(-1)?.rawResponse ?? null,
    usage: totalUsage(attempts),
    attempts,
  };
};

/** Appends one attempt, carrying token usage only when the provider reported it. */
const recordAttempt = (
  attempts: JudgeAttempt[],
  observation: JudgeAttemptObservation,
  rawResponse: JsonValue,
  error?: string,
): void => {
  const usage = observation.usageObserved
    ? { inputTokens: observation.inputTokens, outputTokens: observation.outputTokens }
    : undefined;

  attempts.push({ rawResponse, usage, error });
};

/** The terminal error for an aborted judge signal: caller cancellation, or the elapsed deadline. */
const abortedFailure = (
  signal: AbortSignal,
  timeoutMs: number | undefined,
): { code: AttestMetricErrorCode; message: string } =>
  abortReasonOf(signal) === 'cancelled'
    ? { code: 'metric_cancelled', message: 'Judge request was cancelled.' }
    : { code: 'judge_provider_error', message: `Judge request exceeded ${timeoutMs} ms.` };

/** Maps a failed attempt to its terminal error, or undefined when the metric contract allows a retry. */
const classifyProviderFailure = (
  cause: Error,
  signal: AbortSignal,
  timeoutMs: number | undefined,
): { code: AttestMetricErrorCode; message: string } | undefined => {
  if (signal.aborted) return abortedFailure(signal, timeoutMs);

  if (cause instanceof AttestMetricError) {
    // Already worded as a judge error, such as a failed SDK load, so it is not prefixed again.
    return cause.code === 'judge_unparseable_response'
      ? undefined
      : { code: cause.code, message: cause.message };
  }

  return { code: 'judge_provider_error', message: `Judge provider call failed: ${cause.message}` };
};

/** Runs the structured chat, retrying malformed structured output exactly once. */
const callWithTanStack = <S extends Schema.ConstraintDecoder<unknown> & Schema.Constraint>({
  adapter,
  prompt,
  responseSchema,
  callOptions,
  executeChat,
}: StructuredRequest<S>) =>
  ownOperation((cancelled) =>
    Effect.gen(function* () {
      const outputSchema = structuredOutputSchema(responseSchema);

      const signal = composeAbortSignal(callOptions.signal, callOptions.timeoutMs, cancelled);

      const attempts: JudgeAttempt[] = [];

      for (let attempt = 1; attempt <= MAXIMUM_STRUCTURED_OUTPUT_ATTEMPTS; attempt += 1) {
        // The caller can abort while the SDK loads or between attempts. Nothing is sent after that,
        // so no attempt is recorded.
        if (signal.aborted) {
          const failure = abortedFailure(signal, callOptions.timeoutMs);

          return yield* new AttestMetricError(failure.code, failure.message, {
            cause: signal.reason,
            details: buildJudgeRecord(prompt, attempts),
          });
        }

        const observation: JudgeAttemptObservation = {
          inputTokens: 0,
          outputTokens: 0,
          usageObserved: false,
          rawResponse: undefined,
        };

        const called = yield* Effect.exit(
          executeChat({
            adapter,
            system: prompt.system,
            user: prompt.user,
            signal,
            observation,
            outputSchema,
          }),
        );

        if (Exit.isFailure(called)) {
          const failed = metricFailure(called.cause);

          if (Result.isFailure(failed)) return yield* Effect.failCause(failed.failure);
          const cause = failed.success;
          recordAttempt(
            attempts,
            observation,
            observation.rawResponse ?? { error: cause.message },
            cause.message,
          );
          const failure = classifyProviderFailure(cause, signal, callOptions.timeoutMs);

          if (failure !== undefined)
            return yield* new AttestMetricError(failure.code, failure.message, {
              cause: signal.aborted ? signal.reason : cause,
              details: buildJudgeRecord(prompt, attempts),
            });
          continue;
        }

        const rawResponse = called.value;

        const verdict = parseWithSchema(responseSchema, rawResponse);
        const rawEvidence = observation.rawResponse ?? JSON.stringify(rawResponse);

        if (verdict.ok) {
          recordAttempt(attempts, observation, rawEvidence);

          return { verdict: verdict.value, record: buildJudgeRecord(prompt, attempts) };
        }

        recordAttempt(attempts, observation, rawEvidence, verdict.error.message);
      }

      return yield* Effect.fail(
        new AttestMetricError(
          'judge_unparseable_response',
          'Judge response remained unparseable after one retry.',
          { details: buildJudgeRecord(prompt, attempts) },
        ),
      );
    }),
  );

/** Loads the selected provider and executes a structured model call with the shared retry policy. */
const callStructuredModel = <S extends Schema.ConstraintDecoder<unknown> & Schema.Constraint>(
  call: ModelCall<S>,
  options: StructuredModelOptions = {},
) =>
  Effect.gen(function* () {
    const parsedModel = yield* Effect.try({
      try: () => parseModel(call.prompt.model),
      catch: (cause) =>
        cause instanceof AttestMetricError
          ? cause
          : new MetricOperationError({ reason: 'foreign', cause }),
    });

    // The call deadline excludes a cold SDK import.
    const createAdapter = yield* loadJudgeSdk(() => loadAdapterFactory(parsedModel, options));

    const adapter = yield* Effect.try({
      try: createAdapter,
      catch: (cause) =>
        cause instanceof AttestMetricError
          ? cause
          : new MetricOperationError({ reason: 'foreign', cause }),
    });

    return yield* callWithTanStack({
      ...call,
      adapter,
      executeChat: options.executeChat ?? executeStructuredChat,
    });
  });

export { callStructuredModel, type StructuredModelOptions };
