import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Cause from 'effect/Cause';
import { afterEach, expect, it, vi } from 'vitest';
import type { TurnWriterInput } from '@attest/contracts';
import { writeModelTurn } from '../model-turn-writer.js';

/** Reads the modeled result while keeping its typed error payload. */
const valueFromExit = <A, E>(result: Exit.Exit<A, E>): A => {
  if (Exit.isFailure(result)) throw Cause.squash(result.cause);

  return result.value;
};

const input: TurnWriterInput = {
  instructions: 'Ask for a refund.',
  history: [{ turn_id: 'first', input: 'The item broke.', output: 'How can we help?' }],
  corrections: [{ id: 'eta', instruction: 'Ask for the deadline.' }],
};

afterEach(() => vi.unstubAllEnvs());

it('sends only the writer context and asks for a structured user message', async () => {
  const executeChat = vi.fn(({ user, system }: { user: string; system: string }) => {
    expect(JSON.parse(user)).toEqual(input);
    expect(system).toContain('`history` holds');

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
  ).rejects.toMatchObject({ code: 'spawn_failed', message: 'OPENAI_API_KEY is not set.' });
  expect(executeChat).not.toHaveBeenCalled();
  await expect(
    Effect.runPromiseExit(
      writeModelTurn({ model: 'openai/test', input }, { openaiApiKey: 'dummy', executeChat }),
    ).then(valueFromExit),
  ).rejects.toMatchObject({ code: 'invalid_envelope' });
  expect(executeChat).toHaveBeenCalledTimes(2);
});
