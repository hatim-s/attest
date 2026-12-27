import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import type { InvocationErrorCode, TurnWriterInput } from '@attest/contracts';
import { canonicalStringify } from '@attest/core';
import { AttestMetricError } from '../errors.js';
import type { JudgeCallOptions } from './judge-client.js';
import { callStructuredModel } from './internal/structured-model.js';

const responseSchema = Schema.Struct({ input: Schema.String });

/** Calls the configured model once per generated turn, without consulting the judge cache. */
const writeModelTurn = (model: string, input: TurnWriterInput, callOptions: JudgeCallOptions) =>
  callStructuredModel({
    prompt: {
      model,
      system:
        'Write only the next user input as {"input": string}. Follow the instructions using the prior turns and corrections.',
      user: canonicalStringify(input),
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
