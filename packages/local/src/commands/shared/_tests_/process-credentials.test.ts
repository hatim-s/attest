import * as Effect from 'effect/Effect';
import { describe, expect, it } from 'vitest';

import { valueFromExit } from '../../../internal/effect-exit.js';
import { assertSafeArgv, assertSafeEnvironment } from '../process-credentials.js';

const checkArgv = (argv: string[], owner: 'Agent' | 'Hook' | 'Metric' = 'Agent') =>
  Effect.runPromiseExit(assertSafeArgv({ argv, owner, path: '/argv' })).then(valueFromExit);

const checkEnvironment = (env: Record<string, string>) =>
  Effect.runPromiseExit(assertSafeEnvironment(env, '/env')).then(valueFromExit);

describe('command arguments', () => {
  it.each([
    [['node', './credentials/agent.mjs']],
    [['node', './secret-santa.mjs', '--max-tokens', '5']],
    [['/work/feat-secret-handling/bin/agent', '--token-file', './token']],
    [['node', 'agent.mjs', '--token']],
  ])('accepts the ordinary command %j', async (argv) => {
    await expect(checkArgv(argv)).resolves.toBeUndefined();
  });

  it.each([
    [['node', 'a.mjs', '--token', 'FAKE'], 3],
    [['node', 'a.mjs', '--api-key=FAKE'], 2],
    [['node', 'a.mjs', 'password=FAKE'], 2],
    [['curl', '-H', 'Bearer FAKE'], 2],
  ])('refuses the credential in %j', async (argv, position) => {
    await expect(checkArgv(argv)).rejects.toMatchObject({
      code: 'project_invalid',
      path: `/argv/${position}`,
      hint: 'Pass it with `--env NAME=VARIABLE_NAME` and read NAME in your program.',
    });
  });

  it('does not offer a hook the variables it cannot have', async () => {
    await expect(checkArgv(['x', '--token', 'FAKE'], 'Hook')).rejects.toMatchObject({
      message: 'Hook argv cannot contain credential-like literals.',
      hint: 'Hooks receive no secrets. Let the hook program read this one from a file outside the project.',
    });
  });
});

describe('plain text variables', () => {
  it('accepts settings', async () => {
    await expect(
      checkEnvironment({
        LOG_LEVEL: 'debug',
        BASE_URL: 'http://127.0.0.1:8080/v1/some/long/path',
        MODEL: 'claude-sonnet-5-20270101',
        EMPTY: '',
      }),
    ).resolves.toBeUndefined();
  });

  it.each([
    ['API_KEY', 'x'],
    ['VALUE', `sk-proj-${'aB3dE6gH9'.repeat(4)}`],
    ['VALUE', `xoxb-123456789012-${'aB3dE6gH9'.repeat(3)}`],
    ['VALUE', `Bearer x`],
  ])('refuses %s=%s and points to --env', async (name, value) => {
    const error: unknown = await checkEnvironment({ [name]: value }).catch(
      (cause: unknown) => cause,
    );

    expect(error).toMatchObject({
      message: 'Sensitive environment variables must use references.',
      path: `/env/${name}`,
      hint: 'Use `{ "from_env": "VARIABLE_NAME" }`; literal secrets are never authored. On the command line, pass `--env NAME=VARIABLE_NAME`.',
    });

    if (value.length > 1) expect(JSON.stringify(error)).not.toContain(value);
  });
});
