import * as Effect from 'effect/Effect';
import type { ModelCallCode } from '../../model-call/model-call-error.js';
import { TasdiqMetricError, type TasdiqMetricErrorCode } from '../errors.js';
import type { JudgeClient } from './judge-client.js';
import {
  callStructuredModel,
  type StructuredModelOptions,
} from '../../model-call/structured-model.js';
import { buildJudgePrompt, judgeResponseSchema } from './rubric-prompt.js';

type TanstackJudgeClientOptions = StructuredModelOptions;

const judgeErrorCode = (code: ModelCallCode): TasdiqMetricErrorCode => {
  switch (code) {
    case 'missing_credentials':
      return code;
    case 'invalid_output':
      return 'judge_unparseable_response';
    case 'cancelled':
      return 'metric_cancelled';
    default:
      return 'judge_provider_error';
  }
};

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
      Effect.mapError(
        (error) =>
          new TasdiqMetricError(judgeErrorCode(error.code), error.message, {
            cause: error.cause,
            details: error.details,
          }),
      ),
    ),
});

export { createTanstackJudgeClient, type TanstackJudgeClientOptions };
