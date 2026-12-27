import { agentResourceSchema, commandRequestSchema, parseWithSchema } from '@tasdiq/contracts';
import * as Effect from 'effect/Effect';
import { describe, expect, it } from 'vitest';

import { LocalError } from '../../../errors/index.js';
import { valueFromExit } from '../../../internal/effect-exit.js';
import { parseProcessEnvironment, parseSecretBindings } from '../secret-bindings.js';

const PASTED = 'sk-secret-123';

const parse = (value: string) =>
  Effect.runPromiseExit(parseSecretBindings([value], { path: '--env', allowBareName: true })).then(
    valueFromExit,
  );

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

  it('names the position of the flag that failed, never its text', async () => {
    const exit = await Effect.runPromiseExit(
      parseSecretBindings(['A=B', `C=${PASTED}`, 'D=E'], { path: '--env' }),
    );

    expect(() => valueFromExit(exit)).toThrow('--env number 2 needs the NAME');
    await expect(parse(PASTED)).rejects.toMatchObject({
      message: 'Could not read --env.',
      hint: 'Use --env NAME=VARIABLE_NAME, where VARIABLE_NAME is an environment variable that is set.',
    });
  });

  // Every value is invented. Each one is spelled like a variable name, which the pattern alone allows.
  it.each([
    `ghp_${'aB3dE6gH9'.repeat(4)}`,
    `github_pat_${'11ABCDEFG0'.repeat(2)}_${'x1'.repeat(20)}`,
    `sk_live_${'aB3dE6gH9'.repeat(3)}`,
    'AKIAFAKEFAKEFAKEFAKE',
    `npm_${'aB3dE6gH9'.repeat(4)}`,
    `hf_${'abcdefgh'.repeat(4)}`,
    `a${'0123456789abcdef'.repeat(2)}`,
    'abcdefabcdefabcdefabcdefabcdefab',
    'a1b2c3d4e5f6g7h8i9j0k1l2',
  ])('refuses the token %s as a variable name', async (token) => {
    await expect(parse(`API_TOKEN=${token}`)).rejects.toMatchObject({
      message: '--env needs the NAME of an environment variable, not its value.',
    });
  });

  it.each([
    'npm_config_registry',
    'http_proxy',
    'NPM_TOKEN',
    'GITHUB_PERSONAL_ACCESS_TOKEN_2',
    'AWS_SECRET_ACCESS_KEY',
    'hf_home_directory_path',
    'OPENAIORGANIZATIONIDENTIFIER',
    'sk_live_key',
  ])('accepts the ordinary variable name %s', async (name) => {
    await expect(parse(`X=${name}`)).resolves.toEqual({ X: { from_env: name } });
  });

  it('reads settings beside secrets, and keeps an empty setting and its spaces', async () => {
    const read = (flags: Parameters<typeof parseProcessEnvironment>[0]) =>
      Effect.runPromiseExit(parseProcessEnvironment(flags)).then(valueFromExit);

    await expect(
      read({ env: ['API_KEY=API_KEY'], envLiteral: ['LOG_LEVEL=debug', 'EMPTY=', 'Q= a=b '] }),
    ).resolves.toEqual({
      API_KEY: { from_env: 'API_KEY' },
      LOG_LEVEL: 'debug',
      EMPTY: '',
      Q: ' a=b ',
    });
    await expect(read({ env: ['A=B'], envLiteral: ['A=c'] })).rejects.toThrow('A is set by both');
    await expect(read({})).resolves.toBeUndefined();
  });

  it('refuses a pasted secret in an agent file and a JSON request without repeating it', () => {
    const agent = parseWithSchema(agentResourceSchema, {
      schema: 'tasdiq.agent',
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
      schema: 'tasdiq.command-request',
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

describe('--env-literal', () => {
  const settings = (...envLiteral: string[]) =>
    Effect.runPromiseExit(parseProcessEnvironment({ envLiteral })).then(valueFromExit);

  it('keeps an ordinary setting as plain text', async () => {
    await expect(settings('LOG_LEVEL=debug')).resolves.toEqual({ LOG_LEVEL: 'debug' });
  });

  it.each([
    ['API_KEY=plain-secret', 'API_KEY', '--env API_KEY'],
    ['VALUE=Bearer plain-secret', 'VALUE', '--env VALUE'],
    ['plain secret=Bearer x', 'this value', '--env NAME'],
  ])('refuses the secret in %s and gives the flag for it', async (literal, subject, repair) => {
    const error: unknown = await settings('A=b', literal).catch((cause: unknown) => cause);

    if (!(error instanceof LocalError)) throw new Error('Expected a LocalError.');
    expect(error).toMatchObject({
      code: 'cli_usage',
      message: `--env-literal saves plain text, and ${subject} looks like a secret.`,
      path: '--env-literal',
    });
    expect(error.hint).toContain(`\`${repair}\``);
    expect(JSON.stringify([error.message, error.hint])).not.toMatch(/plain[- ]secret/u);
  });
});
