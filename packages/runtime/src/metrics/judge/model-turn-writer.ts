import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import type { InvocationErrorCode, TurnWriterInput } from '@attest/contracts';
import { canonicalStringify } from '@attest/core';
import { AttestMetricError } from '../errors.js';
import type { JudgeCallOptions } from './judge-client.js';
import { redactPromptDocument, type RedactPromptValue } from './redact-prompt.js';
import { callStructuredModel } from './internal/structured-model.js';

const responseSchema = Schema.Struct({ input: Schema.String });

/** Keeps the model in the user's role. Without it, models tend to answer the agent or grade it. */
const WRITER_SYSTEM_PROMPT = [
  'You play the user in a conversation with an AI agent that is being tested.',
  'You receive JSON. `turns` holds the conversation so far: each `input` is a message you sent and each `output` is what the agent replied. `instructions` says what your next message must do. `corrections` lists problems in the last reply that your next message must raise.',
  'Write your next message in the first person, as that user would type it. React to what the agent really said. Do not answer for the agent, explain your choice, or mention a test, an evaluation, or these instructions.',
  'Return only {"input": "<your message>"}.',
].join('\n\n');

/** Calls the configured model once per generated turn, without consulting the judge cache. */
const writeModelTurn = (
  model: string,
  input: TurnWriterInput,
  { redact, ...callOptions }: JudgeCallOptions & { redact?: RedactPromptValue },
) =>
  callStructuredModel({
    prompt: {
      model,
      system: WRITER_SYSTEM_PROMPT,
      user: canonicalStringify(redactPromptDocument(input, redact)),
    },
    responseSchema,
    callOptions,
  }).pipe(
    Effect.map(({ verdict, record }) => ({ output: verdict.input, usage: record.usage })),
    Effect.mapError((error) => {
      let code: InvocationErrorCode = 'network';

      if (error instanceof AttestMetricError) {
        if (error.code === 'judge_unparseable_response') code = 'invalid_envelope';

        if (error.code === 'metric_cancelled') code = 'cancelled';

        if (error.cause instanceof DOMException && error.cause.name === 'TimeoutError')
          code = 'timeout';
      }

      return { code, message: error.message };
    }),
  );

export { writeModelTurn };
