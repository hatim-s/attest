import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import type { InvocationErrorCode, TurnWriterInput } from '@tasdiq/contracts';
import { canonicalStringify } from '@tasdiq/core';
import { AgentInvocationError } from '@tasdiq/executor/invoke';
import type { ModelCallCode } from '../model-call/model-call-error.js';
import type { ModelCallOptions } from '../model-call/model-call-policy.js';
import { redactPromptDocument, type RedactPromptValue } from '../model-call/redact-prompt.js';
import {
  callStructuredModel,
  type StructuredModelOptions,
} from '../model-call/structured-model.js';

const responseSchema = Schema.Struct({ input: Schema.String });

/** Keeps the model in the user's role. Without it, models tend to answer the agent or grade it. */
const WRITER_SYSTEM_PROMPT = [
  'You play the user in a conversation with an AI agent that is being tested.',
  'You receive JSON. `history` holds the conversation so far: each `input` is a message you sent and each `output` is what the agent replied. `instructions` says what your next message must do. `corrections` lists problems in the last reply that your next message must raise.',
  'Write your next message in the first person, as that user would type it. React to what the agent really said. Do not answer for the agent, explain your choice, or mention a test, an evaluation, or these instructions.',
  'Return only {"input": "<your message>"}.',
].join('\n\n');

const WRITER_FAILURE_CODES = {
  invalid_model: 'invalid_model',
  missing_credentials: 'missing_credentials',
  sdk_unavailable: 'provider_error',
  provider_error: 'provider_error',
  invalid_output: 'invalid_envelope',
  cancelled: 'cancelled',
  timeout: 'timeout',
} as const satisfies Record<ModelCallCode, InvocationErrorCode>;

/** Calls the configured model once per generated turn, without consulting the judge cache. */
const writeModelTurn = (
  options: {
    model: string;
    input: TurnWriterInput;
    redact?: RedactPromptValue;
  } & ModelCallOptions,
  providerOptions?: StructuredModelOptions,
) =>
  callStructuredModel(
    {
      prompt: {
        model: options.model,
        system: WRITER_SYSTEM_PROMPT,
        user: canonicalStringify(redactPromptDocument(options.input, options.redact)),
      },
      responseSchema,
      callOptions: options,
    },
    providerOptions,
  ).pipe(
    Effect.map(({ value, record }) => ({ output: value.input, usage: record.usage })),
    Effect.mapError(
      (error) =>
        new AgentInvocationError(WRITER_FAILURE_CODES[error.code], error.message, { cause: error }),
    ),
  );

export { writeModelTurn };
