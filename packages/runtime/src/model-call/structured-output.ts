import { redactCutText } from '@attest/executor/invoke';
import * as Effect from 'effect/Effect';
import {
  foreignMessage,
  parseWithSchema,
  stripStruct,
  tryPromiseClassify,
} from '@attest/contracts';
import type { JsonValue } from '@attest/contracts';
import type * as TanstackAi from '@tanstack/ai';
import type { AnyTextAdapter, ChatMiddleware } from '@tanstack/ai';
import * as Schema from 'effect/Schema';

import { ModelCallError } from './model-call-error.js';

/** Adapts a strict output contract for both SDK validation and provider JSON Schema generation. */
const structuredOutputSchema = <S extends Schema.ConstraintDecoder<unknown>>(schema: S) => {
  const native = Schema.toStandardJSONSchemaV1(
    Schema.toStandardSchemaV1(schema, {
      parseOptions: { onExcessProperty: 'error', errors: 'all' },
    }),
  );

  // Effect's Standard JSON Schema converter allows extra keys by default.
  return {
    '~standard': {
      ...native['~standard'],
      jsonSchema: {
        input: (options: Parameters<(typeof native)['~standard']['jsonSchema']['input']>[0]) => ({
          ...native['~standard'].jsonSchema.input(options),
          additionalProperties: false,
        }),
        output: (options: Parameters<(typeof native)['~standard']['jsonSchema']['output']>[0]) => ({
          ...native['~standard'].jsonSchema.output(options),
          additionalProperties: false,
        }),
      },
    },
  };
};

/** SDK finalization errors for structured output the provider returned but that failed to parse. */
const unparseableResponseSchema = stripStruct({
  code: Schema.Literals([
    'structured-output-parse-failed',
    'structured-output-validation-failed',
    'structured-output-missing-result',
  ]),
});

const structuredOutputCompleteSchema = stripStruct({
  name: Schema.Literal('structured-output.complete'),
  value: stripStruct({ raw: Schema.String }),
});

const runErrorChunkSchema = stripStruct({
  type: Schema.Literal('RUN_ERROR'),
  message: Schema.optional(Schema.String),
  error: Schema.optional(stripStruct({ message: Schema.String })),
});

/** Captures one provider attempt without conflating its evidence with an earlier structured-output retry. */
type ModelAttemptObservation = {
  inputTokens: number;
  outputTokens: number;
  usageObserved: boolean;
  rawResponse: string | undefined;
  providerError?: string;
};

/** Inputs for one schema-constrained chat call. */
type StructuredChatRequest = {
  adapter: AnyTextAdapter;
  system: string;
  user: string;
  signal: AbortSignal;
  observation: ModelAttemptObservation;
  secrets?: readonly string[];
  outputSchema: ReturnType<typeof structuredOutputSchema>;
};

/** Executes one schema-constrained chat call; injected by tests to avoid provider network calls. */
type StructuredChatExecutor = (request: StructuredChatRequest) => Effect.Effect<JsonValue, Error>;

/**
 * Imports one provider SDK module on first use, so a run without a model call never pays for provider SDKs.
 * A module that fails to load ends only the call that needed it.
 */
const loadModelSdk = <A>(load: () => Promise<A>) =>
  Effect.tryPromise({
    try: load,
    catch: (cause) =>
      new ModelCallError(
        'sdk_unavailable',
        `The model SDK could not load. ${foreignMessage(cause, 'Unknown error.')}`,
        { cause },
      ),
  });

/** Identifies SDK structured-output Errors the metric contract permits retrying exactly once. */
// BOUNDARY: SDK thrown values may carry a structured-output failure code.
const isUnparseableResponse = (sdk: typeof TanstackAi, cause: unknown): cause is Error =>
  cause instanceof sdk.StandardSchemaValidationError ||
  (cause instanceof Error && parseWithSchema(unparseableResponseSchema, cause).ok);

/**
 * Calls the structured chat SDK and classifies its rejection at the call: unparseable output
 * becomes a retryable `invalid_output`, anything else a foreign operation failure.
 */
const callStructuredChat = <A>(
  evaluate: (sdk: typeof TanstackAi, signal: AbortSignal) => PromiseLike<A>,
) =>
  Effect.flatMap(
    loadModelSdk(() => import('@tanstack/ai')),
    (sdk) =>
      tryPromiseClassify(
        (signal) => evaluate(sdk, signal),
        (cause) =>
          isUnparseableResponse(sdk, cause)
            ? new ModelCallError('invalid_output', cause.message, { cause })
            : new ModelCallError(
                'provider_error',
                `The model provider call failed. ${foreignMessage(cause, 'Unknown error.')}`,
                { cause },
              ),
      ),
  );

/** Captures one attempt's provider bytes and token deltas without exposing SDK objects to persistence. */
const createRecordMiddleware = (observation: ModelAttemptObservation): ChatMiddleware => ({
  name: 'attest-model-record',
  onChunk: (_context, chunk) => {
    if (chunk.type !== 'CUSTOM') {
      const runError = parseWithSchema(runErrorChunkSchema, chunk);

      if (runError.ok)
        observation.providerError = runError.value.error?.message ?? runError.value.message;

      return;
    }

    const complete = parseWithSchema(structuredOutputCompleteSchema, chunk);

    if (complete.ok) {
      observation.rawResponse = complete.value.value.raw;
    }
  },
  onUsage: (_context, providerUsage) => {
    observation.usageObserved = true;
    observation.inputTokens += providerUsage.promptTokens;
    observation.outputTokens += providerUsage.completionTokens;
  },
});

/** Runs the real TanStack structured chat, forwarding the caller's signal to the SDK's controller. */
const executeStructuredChat: StructuredChatExecutor = (request) =>
  Effect.gen(function* () {
    const abortController = new AbortController();
    const { signal } = request;
    const forwardAbort = (): void => abortController.abort(signal.reason);

    if (signal.aborted) {
      forwardAbort();
    }

    signal.addEventListener('abort', forwardAbort, { once: true });

    return yield* Effect.gen(function* () {
      const response = yield* callStructuredChat((sdk) =>
        sdk.chat({
          adapter: request.adapter,
          systemPrompts: [request.system],
          messages: [{ role: 'user', content: request.user }],
          outputSchema: request.outputSchema,
          stream: false,
          abortController,
          middleware: [createRecordMiddleware(request.observation)],
          debug: false,
        }),
      ).pipe(
        Effect.mapError((error) => {
          const message = request.observation.providerError;

          return message === undefined || message.trim() === ''
            ? error
            : new ModelCallError(
                'provider_error',
                redactCutText({ text: message, cut: undefined }, request.secrets ?? []).text,
                { cause: error },
              );
        }),
      );

      const parsed = parseWithSchema(Schema.Json, response);

      return parsed.ok
        ? parsed.value
        : yield* Effect.fail(
            new ModelCallError('invalid_output', 'The model response was not JSON.', {
              cause: parsed.error,
            }),
          );
    }).pipe(Effect.ensuring(Effect.sync(() => signal.removeEventListener('abort', forwardAbort))));
  });

export {
  callStructuredChat,
  executeStructuredChat,
  structuredOutputSchema,
  loadModelSdk,
  type ModelAttemptObservation,
  type StructuredChatExecutor,
};
