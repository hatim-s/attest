import * as Effect from 'effect/Effect';
import { ModelCallError } from '../../model-call/model-call-error.js';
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
      Effect.mapError((error) => {
        if (!(error instanceof ModelCallError)) return error;

        const code =
          error.code === 'invalid_output'
            ? 'judge_unparseable_response'
            : error.code === 'cancelled'
              ? 'metric_cancelled'
              : 'judge_provider_error';

        const message =
          error.code === 'missing_credentials' ? error.message : `Judge ${error.message}`;

        return new AttestMetricError(code, message, { cause: error.cause, details: error.details });
      }),
    ),
});

export { createTanstackJudgeClient, type TanstackJudgeClientOptions };
