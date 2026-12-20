import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import * as Effect from 'effect/Effect';

const loaded = [];

let openaiInstallBroken = false;

// `node --test` gives this file its own process, so the hooks see the first load of the runtime.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (openaiInstallBroken && specifier === '@tanstack/ai-openai')
      throw new Error('simulated broken install');

    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    loaded.push(url);

    return nextLoad(url, context);
  },
});

const sdkModules = (name) => loaded.filter((url) => url.includes(name));

test('judge provider SDKs load only when a judge call needs them', async () => {
  const { createTanstackJudgeClient } = await import('../../dist/index.js');

  for (const name of ['/@tanstack/ai', '/openai/', '/@anthropic-ai/'])
    assert.deepEqual(sdkModules(name), [], `importing the runtime loaded ${name}`);

  const client = createTanstackJudgeClient({
    anthropicApiKey: 'test-key',
    openaiApiKey: 'test-key',
    executeChat: () => Effect.succeed({ score: 1, rationale: 'Correct.' }),
  });

  const score = (model) =>
    Effect.runPromise(
      client.scoreRubric({
        model,
        rubric: 'Score correctness.',
        document: { input: {}, output: {}, expected: {}, traceSummary: undefined },
      }),
    );

  await score('anthropic/claude-sonnet-5');

  // Also proves the hook sees SDK modules, so the empty lists above are meaningful.
  assert.notDeepEqual(sdkModules('/@anthropic-ai/'), []);
  assert.deepEqual(sdkModules('/openai/'), []);

  openaiInstallBroken = true;

  await assert.rejects(score('openai/gpt-5'), {
    code: 'judge_provider_error',
    message: 'Judge SDK failed to load: simulated broken install',
  });
});
