import * as Effect from 'effect/Effect';
import { valueFromExit } from '@attest/executor/lifecycle';
import { afterEach, expect, it, vi } from 'vitest';
import type { TurnWriterInput } from '@attest/contracts';
import { ModelCallError } from '../../model-call/model-call-error.js';
import { writeModelTurn } from '../model-turn-writer.js';

const input: TurnWriterInput = {
  instructions: 'Ask for a refund.',
  history: [{ turn_id: 'first', input: 'The item broke.', output: 'How can we help?' }],
  corrections: [{ id: 'eta', instruction: 'Ask for the deadline.' }],
};

afterEach(() => vi.unstubAllEnvs());

it('sends only the writer context and asks for a structured user message', async () => {
  const executeChat = vi.fn(({ user }: { user: string }) => {
    expect(JSON.parse(user)).toEqual(input);

    return Effect.succeed({ input: 'Can I have a refund?' });
  });

  await expect(
    Effect.runPromiseExit(
      writeModelTurn({ model: 'openai/test', input }, { openaiApiKey: 'dummy', executeChat }),
    ).then(valueFromExit),
  ).resolves.toMatchObject({ output: 'Can I have a refund?' });
  expect(executeChat).toHaveBeenCalledTimes(1);
});

it('identifies missing credentials before dispatch and retries an invalid response once', async () => {
  vi.stubEnv('OPENAI_API_KEY', '');
  const executeChat = vi.fn(() => Effect.succeed({ output: 'wrong field' }));

  await expect(
    Effect.runPromiseExit(writeModelTurn({ model: 'openai/test', input }, { executeChat })).then(
      valueFromExit,
    ),
  ).rejects.toMatchObject({
    code: 'missing_credentials',
    message: 'OPENAI_API_KEY is not set. Set it in the environment that runs Attest.',
  });
  expect(executeChat).not.toHaveBeenCalled();
  await expect(
    Effect.runPromiseExit(
      writeModelTurn({ model: 'openai/test', input }, { openaiApiKey: 'dummy', executeChat }),
    ).then(valueFromExit),
  ).rejects.toMatchObject({ code: 'invalid_envelope' });
  expect(executeChat).toHaveBeenCalledTimes(2);
});

it('distinguishes an invalid model from a provider failure', async () => {
  const executeChat = vi.fn(() =>
    Effect.fail(new ModelCallError('provider_error', 'Fixture provider unavailable.')),
  );

  await expect(
    Effect.runPromiseExit(writeModelTurn({ model: 'unknown/test', input }, { executeChat })).then(
      valueFromExit,
    ),
  ).rejects.toMatchObject({ code: 'invalid_model' });
  expect(executeChat).not.toHaveBeenCalled();

  await expect(
    Effect.runPromiseExit(
      writeModelTurn({ model: 'openai/test', input }, { openaiApiKey: 'dummy', executeChat }),
    ).then(valueFromExit),
  ).rejects.toMatchObject({ code: 'provider_error' });
});
