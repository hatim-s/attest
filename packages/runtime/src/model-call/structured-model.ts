import * as Cause from 'effect/Cause';
import { withCancellationOwner } from '@attest/executor/lifecycle';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Result from 'effect/Result';
import type * as Schema from 'effect/Schema';
import { parseWithSchema } from '@attest/contracts';
import type { AnyTextAdapter } from '@tanstack/ai';
import type { AnthropicChatModel } from '@tanstack/ai-anthropic';
import type { OpenAIChatModel } from '@tanstack/ai-openai';

import type { JsonValue } from '@attest/contracts';

import { abortReasonOf, composeAbortSignal } from '../internal/abort-signal.js';
import { ModelCallError, type ModelCallCode } from './model-call-error.js';
import type { ModelAttempt, ModelRecord, ModelUsage } from './model-record.js';
import {
  executeStructuredChat,
  loadModelSdk,
  structuredOutputSchema,
  type ModelAttemptObservation,
  type StructuredChatExecutor,
} from './structured-output.js';
import {
  MODEL_REQUEST_PARAMS,
  MAXIMUM_STRUCTURED_OUTPUT_ATTEMPTS,
  type ModelCallOptions,
} from './model-call-policy.js';

/** Supplies optional explicit credentials while leaving undefined keys to provider environment detection. */
type StructuredModelOptions = {
  anthropicApiKey?: string;
  openaiApiKey?: string;
  /** Replaces the SDK chat call so scoring can be exercised without provider network access. */
  executeChat?: StructuredChatExecutor;
};

/** Represents the only provider prefixes supported by the installed TanStack adapter set. */
type ParsedModel = { provider: 'anthropic' | 'openai'; model: string };

/** Everything one model call needs; the adapter is already bound to the parsed model. */
type ModelPrompt = { model: string; system: string; user: string };

type ModelCall<S> = {
  prompt: ModelPrompt;
  responseSchema: S;
  callOptions: ModelCallOptions;
};

type StructuredRequest<S> = ModelCall<S> & {
  adapter: AnyTextAdapter;
  executeChat: StructuredChatExecutor;
  secrets: readonly string[];
};

/** Parses the spec's provider/model identifier and rejects unsupported prefixes with a stable error code. */
const parseModel = (qualifiedModel: string): ParsedModel => {
  const separatorIndex = qualifiedModel.indexOf('/');

  if (separatorIndex <= 0 || separatorIndex === qualifiedModel.length - 1) {
    throw new ModelCallError(
      'invalid_model',
      `Model "${qualifiedModel}" must use provider/model form, for example anthropic/claude-sonnet-5.`,
    );
  }

  const provider = qualifiedModel.slice(0, separatorIndex);
  const model = qualifiedModel.slice(separatorIndex + 1);

  if (provider !== 'anthropic' && provider !== 'openai') {
    throw new ModelCallError(
      'invalid_model',
      `Provider "${provider}" is unsupported. Configure an anthropic/* or openai/* model.`,
    );
  }

  return { provider, model };
};

/** Names the variable to set. The SDK's own message goes through a generic wrapper and is lost. */
const requireApiKey = (name: 'ANTHROPIC_API_KEY' | 'OPENAI_API_KEY'): void => {
  if (process.env[name] === undefined || process.env[name] === '')
    throw new ModelCallError(
      'missing_credentials',
      `${name} is not set. Set it in the environment that runs Attest.`,
    );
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

    // SDK model unions age faster than provider APIs; runtime provider failures retain their call record.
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
const totalUsage = (attempts: readonly ModelAttempt[]): ModelUsage | undefined => {
  let total: Required<ModelUsage> | undefined;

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
const buildModelRecord = (prompt: ModelPrompt, attempts: ModelAttempt[]): ModelRecord => {
  return {
    request: {
      model: prompt.model,
      system: prompt.system,
      user: prompt.user,
      params: MODEL_REQUEST_PARAMS,
    },
    rawResponse: attempts.at(-1)?.rawResponse ?? null,
    usage: totalUsage(attempts),
    attempts,
  };
};

/** Appends one attempt, carrying token usage only when the provider reported it. */
const recordAttempt = (
  attempts: ModelAttempt[],
  observation: ModelAttemptObservation,
  rawResponse: JsonValue,
  error?: string,
): void => {
  const usage = observation.usageObserved
    ? { inputTokens: observation.inputTokens, outputTokens: observation.outputTokens }
    : undefined;

  attempts.push({ rawResponse, usage, error });
};

/** The terminal error for an aborted model signal: caller cancellation, or the elapsed deadline. */
const abortedFailure = (
  signal: AbortSignal,
  timeoutMs: number | undefined,
): { code: ModelCallCode; message: string } =>
  abortReasonOf(signal) === 'cancelled'
    ? { code: 'cancelled', message: 'The model request was cancelled.' }
    : { code: 'timeout', message: `The model request exceeded ${timeoutMs} ms.` };

/** Maps a failed attempt to its terminal error, or undefined when the output contract allows a retry. */
const classifyProviderFailure = (
  cause: Error,
  signal: AbortSignal,
  timeoutMs: number | undefined,
): { code: ModelCallCode; message: string } | undefined => {
  if (signal.aborted) return abortedFailure(signal, timeoutMs);

  if (cause instanceof ModelCallError) {
    // Already worded as a model error, such as a failed SDK load, so it is not prefixed again.
    return cause.code === 'invalid_output'
      ? undefined
      : { code: cause.code, message: cause.message };
  }

  return { code: 'provider_error', message: `The model provider call failed. ${cause.message}` };
};

/** Runs the structured chat, retrying malformed structured output exactly once. */
const callWithTanStack = <S extends Schema.ConstraintDecoder<unknown> & Schema.Constraint>({
  adapter,
  prompt,
  responseSchema,
  callOptions,
  executeChat,
  secrets,
}: StructuredRequest<S>) =>
  withCancellationOwner(
    (cancelled) =>
      Effect.gen(function* () {
        const outputSchema = structuredOutputSchema(responseSchema);

        const signal = composeAbortSignal(callOptions.signal, callOptions.timeoutMs, cancelled);

        const attempts: ModelAttempt[] = [];

        for (let attempt = 1; attempt <= MAXIMUM_STRUCTURED_OUTPUT_ATTEMPTS; attempt += 1) {
          // The caller can abort while the SDK loads or between attempts. Nothing is sent after that,
          // so no attempt is recorded.
          if (signal.aborted) {
            const failure = abortedFailure(signal, callOptions.timeoutMs);

            return yield* Effect.fail(
              new ModelCallError(failure.code, failure.message, {
                cause: signal.reason,
                details: buildModelRecord(prompt, attempts),
              }),
            );
          }

          const observation: ModelAttemptObservation = {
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
              secrets,
            }),
          );

          if (Exit.isFailure(called)) {
            if (Cause.hasDies(called.cause) || Cause.hasInterrupts(called.cause)) {
              return yield* Effect.failCause(
                Cause.map(
                  called.cause,
                  (cause) =>
                    new ModelCallError('provider_error', 'The model provider call failed.', {
                      cause,
                    }),
                ),
              );
            }

            const failed = Cause.findError(called.cause);

            if (Result.isFailure(failed))
              return yield* Effect.fail(
                new ModelCallError(
                  'provider_error',
                  'The model provider call failed without an error.',
                ),
              );
            const cause = failed.success;
            recordAttempt(
              attempts,
              observation,
              observation.rawResponse ?? { error: cause.message },
              cause.message,
            );
            const failure = classifyProviderFailure(cause, signal, callOptions.timeoutMs);

            if (failure !== undefined)
              return yield* Effect.fail(
                new ModelCallError(failure.code, failure.message, {
                  cause: signal.aborted ? signal.reason : cause,
                  details: buildModelRecord(prompt, attempts),
                }),
              );
            continue;
          }

          const rawResponse = called.value;

          const parsed = parseWithSchema(responseSchema, rawResponse);
          const rawEvidence = observation.rawResponse ?? JSON.stringify(rawResponse);

          if (parsed.ok) {
            recordAttempt(attempts, observation, rawEvidence);

            return { value: parsed.value, record: buildModelRecord(prompt, attempts) };
          }

          recordAttempt(attempts, observation, rawEvidence, parsed.error.message);
        }

        return yield* Effect.fail(
          new ModelCallError(
            'invalid_output',
            'The model response remained unparseable after one retry.',
            {
              details: buildModelRecord(prompt, attempts),
            },
          ),
        );
      }),
    () => new ModelCallError('cancelled', 'The model request was cancelled.'),
    (cause) => cause,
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
        cause instanceof ModelCallError
          ? cause
          : new ModelCallError('invalid_model', 'The model identifier could not be parsed.', {
              cause,
            }),
    });

    // The call deadline excludes a cold SDK import.
    const createAdapter = yield* loadModelSdk(() => loadAdapterFactory(parsedModel, options));

    const adapter = yield* Effect.try({
      try: createAdapter,
      catch: (cause) =>
        cause instanceof ModelCallError
          ? cause
          : new ModelCallError(
              'provider_error',
              'The model provider adapter could not be created.',
              { cause },
            ),
    });

    return yield* callWithTanStack({
      ...call,
      adapter,
      executeChat: options.executeChat ?? executeStructuredChat,
      secrets: [
        options.openaiApiKey ?? process.env.OPENAI_API_KEY,
        options.anthropicApiKey ?? process.env.ANTHROPIC_API_KEY,
      ].filter((value): value is string => value !== undefined && value.length > 0),
    });
  });

export { callStructuredModel, type StructuredModelOptions };
