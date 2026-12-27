import type { JudgeClient } from './judge-client.js';
import { callStructuredModel, type StructuredModelOptions } from './internal/structured-model.js';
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
    ),
});

export { createTanstackJudgeClient, type TanstackJudgeClientOptions };
