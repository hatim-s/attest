import { valueFromExit } from '@tasdiq/executor/lifecycle';
import { foreign } from '../../internal/operation.js';
import * as Effect from 'effect/Effect';
import type { JsonValue } from '@tasdiq/contracts';
import { StandardSchemaValidationError } from '@tanstack/ai';
import { describe, expect, it, vi } from 'vitest';

import type { JudgeCallOptions, JudgeRequest } from '../judge-client.js';
import {
  callStructuredChat,
  loadModelSdk,
  type StructuredChatExecutor,
} from '../../../model-call/structured-output.js';
import { createTanstackJudgeClient } from '../tanstack-judge-client.js';
import { deferred } from '../../../_tests_/support/deferred.js';
import { TestFailure } from '../../../_tests_/support/test-failure.js';

const request: JudgeRequest = {
  model: 'anthropic/claude-sonnet-5',
  rubric: 'Score correctness.',
  document: { input: {}, output: {}, expected: {}, traceSummary: undefined },
};

const malformed = (message: string): StandardSchemaValidationError =>
  Object.assign(new StandardSchemaValidationError([{ message }]), { message });

/** An SDK finalization error that carries a retryable structured-output code and other fields. */
class StructuredOutputError extends Error {
  readonly code = 'structured-output-parse-failed';
  readonly extra = 1;
}

/** Scripts structured-chat results; Errors reject through the production SDK classifier. */
const scriptedExecutor = (scripts: (JsonValue | Error)[]): StructuredChatExecutor => {
  return (chatRequest) => {
    const script = scripts.shift();

    if (script instanceof Error) {
      chatRequest.observation.rawResponse = `error:${script.message}`;

      return callStructuredChat(() => Promise.reject(script));
    }

    if (script === undefined) throw new Error('The judge requested an unscripted response.');
    chatRequest.observation.rawResponse = JSON.stringify(script);

    return Effect.succeed(script);
  };
};

/** Scores through the public client with an injected chat call and a dummy API key. */
const score = (executeChat: StructuredChatExecutor, callOptions?: JudgeCallOptions) =>
  createTanstackJudgeClient({ anthropicApiKey: 'test-key', executeChat }).scoreRubric(
    request,
    callOptions,
  );

/**
 * Builds a provider call that never settles until the composed signal aborts. `started` resolves once
 * the call is in flight, since the provider SDK loads before it.
 */
const pendingUntilAbort = () => {
  const started = deferred<void>();

  const executeChat: StructuredChatExecutor = (chatRequest) =>
    foreign(
      () =>
        new Promise((_resolve, reject) => {
          chatRequest.observation.rawResponse = 'partial provider bytes';
          started.resolve();

          if (chatRequest.signal.aborted) {
            reject(new TestFailure({ message: 'aborted provider call' }));

            return;
          }

          chatRequest.signal.addEventListener(
            'abort',
            () => reject(new TestFailure({ message: 'aborted provider call' })),
            { once: true },
          );
        }),
    );

  return { executeChat, started: started.promise };
};

describe('createTanstackJudgeClient', () => {
  it.each(['model-only', '/model', 'openai/', 'unsupported/model'])(
    'rejects invalid model %s before any provider call',
    async (model) => {
      const client = createTanstackJudgeClient({ executeChat: scriptedExecutor([]) });

      await expect(
        Effect.runPromiseExit(client.scoreRubric({ ...request, model })).then(valueFromExit),
      ).rejects.toMatchObject({
        code: 'judge_provider_error',
      });
    },
  );

  it('returns a valid first response with one recorded attempt', async () => {
    const outcome = await Effect.runPromiseExit(
      score(scriptedExecutor([{ score: 1, rationale: 'Correct.' }])),
    ).then(valueFromExit);

    expect(outcome.verdict).toEqual({ score: 1, rationale: 'Correct.' });
    expect(outcome.record.attempts).toHaveLength(1);
    expect(outcome.record.request.params).toEqual({
      stream: false,
      structuredOutput: true,
      maximumAttempts: 2,
    });
  });

  it('records both malformed attempts on judge_unparseable_response', async () => {
    // Both retryable SDK shapes: a schema validation error and an Error with a structured-output code.
    const execute = scriptedExecutor([malformed('first'), new StructuredOutputError('second')]);

    await expect(Effect.runPromiseExit(score(execute)).then(valueFromExit)).rejects.toMatchObject({
      code: 'judge_unparseable_response',
      details: { attempts: [{ error: 'first' }, { error: 'second' }] },
    });
  });

  it('recovers from malformed output and retains both attempts', async () => {
    const outcome = await Effect.runPromiseExit(
      score(scriptedExecutor([malformed('first'), { score: 0.75, rationale: 'Recovered.' }])),
    ).then(valueFromExit);

    expect(outcome.verdict).toEqual({ score: 0.75, rationale: 'Recovered.' });
    expect(outcome.record.attempts).toHaveLength(2);
    expect(outcome.record.attempts[0]?.error).toBe('first');
  });

  it('fails a non-Error rejection as a provider error without retrying', async () => {
    const execute: StructuredChatExecutor = () =>
      callStructuredChat(() =>
        // The SDK boundary must handle non-Error rejections, so this test sends one on purpose.
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
        Promise.reject({ code: 'structured-output-parse-failed' }),
      );

    await expect(Effect.runPromiseExit(score(execute)).then(valueFromExit)).rejects.toMatchObject({
      code: 'judge_provider_error',
      message: 'The model provider call failed. Unknown error.',
      details: { attempts: [{ error: 'The model provider call failed. Unknown error.' }] },
    });
  });

  it('retains the attempted record when the provider fails', async () => {
    await expect(
      Effect.runPromiseExit(
        score(scriptedExecutor([new TestFailure({ message: 'provider unavailable' })])),
      ).then(valueFromExit),
    ).rejects.toMatchObject({
      code: 'judge_provider_error',
      details: {
        attempts: [
          {
            rawResponse: 'error:provider unavailable',
            error: 'The model provider call failed. provider unavailable',
          },
        ],
      },
    });
  });

  it('does not call the provider when the caller aborts while the SDK loads', async () => {
    const controller = new AbortController();

    const executeChat = vi.fn<StructuredChatExecutor>(() =>
      Effect.succeed({ score: 1, rationale: 'Correct.' }),
    );

    const scoring = Effect.runPromiseExit(score(executeChat, { signal: controller.signal })).then(
      valueFromExit,
    );

    // The adapter import is still pending here, because import() never settles synchronously.
    controller.abort(new Error('caller cancelled'));

    await expect(scoring).rejects.toMatchObject({
      code: 'metric_cancelled',
      details: { attempts: [] },
    });
    expect(executeChat).not.toHaveBeenCalled();
  });

  it('reports a failed SDK load once, as a provider error', async () => {
    const execute: StructuredChatExecutor = () =>
      loadModelSdk(() => Promise.reject(new TestFailure({ message: 'module not found' })));

    await expect(Effect.runPromiseExit(score(execute)).then(valueFromExit)).rejects.toMatchObject({
      code: 'judge_provider_error',
      message: 'The model SDK could not load. module not found',
    });
  });

  it('maps mid-call caller abort to metric_cancelled with the attempted record', async () => {
    const controller = new AbortController();
    const provider = pendingUntilAbort();

    const scoring = Effect.runPromiseExit(
      score(provider.executeChat, { signal: controller.signal }),
    ).then(valueFromExit);

    await provider.started;
    controller.abort(new Error('caller cancelled'));

    await expect(scoring).rejects.toMatchObject({
      code: 'metric_cancelled',
      details: {
        rawResponse: 'partial provider bytes',
        attempts: [{ rawResponse: 'partial provider bytes', error: 'aborted provider call' }],
      },
    });
  });

  it('maps a deadline abort to judge_provider_error with the attempted record', async () => {
    const controller = new AbortController();
    const provider = pendingUntilAbort();

    const scoring = Effect.runPromiseExit(
      score(provider.executeChat, { signal: controller.signal, timeoutMs: 60_000 }),
    ).then(valueFromExit);

    await provider.started;
    controller.abort(new DOMException('deadline reached', 'TimeoutError'));

    await expect(scoring).rejects.toMatchObject({
      code: 'judge_provider_error',
      message: 'The model request exceeded 60000 ms.',
      details: { attempts: [{ rawResponse: 'partial provider bytes' }] },
    });
  });
});
