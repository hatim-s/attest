import * as Effect from 'effect/Effect';
import { AttestMetricError } from '../errors.js';
import type { JudgeClient } from './judge-client.js';
import {
  callStructuredModel,
  type StructuredModelOptions,
} from '../../model-call/structured-model.js';
import { buildJudgePrompt, judgeResponseSchema } from './rubric-prompt.js';

type TanstackJudgeClientOptions = StructuredModelOptions;

/** Creates the judge client using the shared provider adapters and structured output policy. */
const createTanstackJudgeClient = (options: TanstackJudgeClientOptions = {}): JudgeClient => ({
  scoreRubric: (request, callOptions = {}) =>
    callStructuredModel(
      {
        prompt: { model: request.model, ...buildJudgePrompt(request) },
        responseSchema: judgeResponseSchema,
        callOptions,
      },
      options,
    ).pipe(
      Effect.map(({ value, record }) => ({ verdict: value, record })),
      Effect.mapError((error) => {
        const code =
          error.code === 'invalid_output'
            ? 'judge_unparseable_response'
            : error.code === 'cancelled'
              ? 'metric_cancelled'
              : 'judge_provider_error';

        return new AttestMetricError(code, error.message, {
          cause: error.cause,
          details: error.details,
        });
      }),
    ),
});

export { createTanstackJudgeClient, type TanstackJudgeClientOptions };
