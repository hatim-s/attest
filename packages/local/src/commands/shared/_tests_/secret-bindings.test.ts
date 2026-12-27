import { agentResourceSchema, commandRequestSchema, parseWithSchema } from '@attest/contracts';
import * as Effect from 'effect/Effect';
import { describe, expect, it } from 'vitest';

import { LocalError } from '../../../errors/index.js';
import { valueFromExit } from '../../../internal/effect-exit.js';
import { parseSecretBindings } from '../secret-bindings.js';

const PASTED = 'sk-secret-123';

const parse = (value: string) =>
  Effect.runPromiseExit(parseSecretBindings([value], '--env')).then(valueFromExit);

describe('environment variable names', () => {
  it('stores the name of a variable', async () => {
    await expect(parse('API_KEY=_My_KEY2')).resolves.toEqual({
      API_KEY: { from_env: '_My_KEY2' },
    });
  });

  it.each([`API_KEY=${PASTED}`, PASTED, `=${PASTED}`, `API_KEY=2${PASTED}`])(
    'refuses %s without repeating it',
    async (value) => {
      const error: unknown = await parse(value).catch((cause: unknown) => cause);

      if (!(error instanceof LocalError)) throw new Error('Expected a LocalError.');
      expect(error).toMatchObject({ code: 'cli_usage', path: '--env' });
      expect(JSON.stringify([error.message, error.hint, error.details])).not.toContain(PASTED);
    },
  );

  it('refuses a pasted secret in an agent file and a JSON request without repeating it', () => {
    const agent = parseWithSchema(agentResourceSchema, {
      schema: 'attest.agent',
      id: 'a',
      name: 'A',
      transport: {
        kind: 'native_cli',
        lifecycle: 'per_case',
        argv: ['node'],
        env: { API_KEY: { from_env: PASTED } },
      },
    });

    const request = parseWithSchema(commandRequestSchema, {
      schema: 'attest.command-request',
      command: 'agent.import',
      source: 'a.curl',
      source_type: 'curl',
      as: 'a',
      header_env: { 'X-Auth': PASTED },
      extraction: { result_pointer: '' },
    });

    for (const parsed of [agent, request]) {
      if (parsed.ok) throw new Error('Expected the schema to refuse a pasted secret.');
      expect(JSON.stringify(parsed.error.issues)).toContain('NAME of an environment variable');
      expect(JSON.stringify(parsed.error.issues)).not.toContain(PASTED);
    }
  });
});
