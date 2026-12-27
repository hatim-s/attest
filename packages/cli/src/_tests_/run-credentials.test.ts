import { chmod, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { parseWithSchemaSync, stripStruct } from '@tasdiq/contracts';
import * as Schema from 'effect/Schema';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';

import { createEmptyProject, runJson } from './support/cli-test-support.js';

const ANSWER = "process.stdin.resume().on('end', () => console.log('hello'));";

const GRADE = `process.stdin.resume().on('end', () => console.log('{"score":1,"pass":true}'));`;

/** Adds one agent and one test for each list of metrics, with a single case. */
const createProject = async ({
  agentOptions = [],
  metrics,
}: {
  agentOptions?: string[];
  metrics: Record<string, string[]>;
}): Promise<string> => {
  const root = await createEmptyProject();
  await writeFile(join(root, 'agent.mjs'), ANSWER);
  await writeFile(join(root, 'grade.mjs'), GRADE);
  await writeFile(join(root, 'cases.json'), JSON.stringify([{ id: 'one', input: 'hi' }]));

  const run = async (command: string[]) => {
    const { document, exitCode } = await runJson(root, command);
    expect(exitCode, JSON.stringify(document)).toBe(0);
  };

  const argv = JSON.stringify([process.execPath, './agent.mjs']);
  await run(['agent', 'add', 'shop', '--argv-json', argv, '--stdout', 'text', ...agentOptions]);

  for (const [id, options] of Object.entries(metrics))
    await run(['metric', 'add', id, ...options, '--yes']);

  await run([
    ...['test', 'add', 'smoke', '--agent', 'shop', '--cases', 'cases.json'],
    ...Object.keys(metrics).flatMap((id) => ['--metric', id]),
  ]);

  return root;
};

const COMMAND = [
  '--preset',
  'command',
  '--argv-json',
  JSON.stringify([process.execPath, './grade.mjs']),
];

const EQUALS = ['--preset', 'output-equals', '--value', '"hello"'];

afterEach(() => vi.unstubAllEnvs());

it('grades a case with an HTTP service, which gets the request that a command gets', async () => {
  vi.stubEnv('GRADE_TOKEN', 'grade-token-81');
  const requests: { body: unknown; token: unknown }[] = [];

  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
    request.on('end', () => {
      requests.push({ body: JSON.parse(body), token: request.headers['x-token'] });
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ score: 0.4, pass: false, rationale: 'Too short.' }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => void server.close());
  const { port } = parseWithSchemaSync(stripStruct({ port: Schema.Finite }), server.address());

  const root = await createProject({
    metrics: {
      remote: [
        ...['--preset', 'http', '--url', `http://127.0.0.1:${port}/score`],
        ...['--header-env', 'X-Token=GRADE_TOKEN'],
      ],
    },
  });

  const { document, exitCode } = await runJson(root, ['eval', 'run', 'smoke']);

  expect(exitCode, JSON.stringify(document)).toBe(1);
  expect(document).toMatchObject({
    result: {
      failing_cases: [
        { metrics: [{ metric_id: 'remote', status: 'evaluated', score: 0.4, pass: false }] },
      ],
    },
  });
  expect(requests).toEqual([
    {
      token: 'grade-token-81',
      body: {
        protocol: 'tasdiq.metric-evaluation',
        case: { id: 'one', input: 'hi' },
        output: 'hello',
        trace: null,
        artifacts: [],
        artifact_dir: null,
      },
    },
  ]);
});

it.each([
  ['a command', COMMAND.concat('--env', 'TOKEN=UNSET_GRADE_TOKEN')],
  [
    'an HTTP service',
    [
      '--preset',
      'http',
      '--url',
      'http://127.0.0.1:9/',
      '--header-env',
      'X-Token=UNSET_GRADE_TOKEN',
    ],
  ],
])(
  'names the missing variable of %s that grades, and keeps the other metrics',
  async (_name, options) => {
    const root = await createProject({ metrics: { grade: options, same: EQUALS } });
    const { document, exitCode } = await runJson(root, ['eval', 'run', 'smoke']);

    expect(exitCode).toBe(4);
    expect(document).toMatchObject({
      error: {
        message: '1 of 1 cases errored.',
        retryable: false,
        details: {
          failing_cases: [
            {
              reason:
                'grade error: missing_credentials: UNSET_GRADE_TOKEN is not set. Set it in the environment that runs Tasdiq.',
              metrics: [
                { metric_id: 'grade', status: 'error', kind: 'missing_credentials' },
                { metric_id: 'same', status: 'evaluated', pass: true },
              ],
            },
          ],
        },
      },
    });
  },
);

it('does not call a missing variable of a metric test worth another try', async () => {
  const root = await createProject({
    metrics: { grade: COMMAND.concat('--env', 'TOKEN=UNSET_GRADE_TOKEN') },
  });

  await writeFile(
    join(root, 'fixture.json'),
    JSON.stringify({
      schema: 'tasdiq.metric-test-fixture',
      case: { id: 'one', input: 'hi' },
      output: 'hello',
      trace: null,
      expected_pass: true,
    }),
  );

  expect(
    await runJson(root, ['metric', 'test', 'grade', '--fixture', 'fixture.json']),
  ).toMatchObject({
    exitCode: 4,
    document: {
      error: {
        code: 'metric_infrastructure_failed',
        message:
          'Metric test failed: UNSET_GRADE_TOKEN is not set. Set it in the environment that runs Tasdiq.',
        retryable: false,
      },
    },
  });
});

it('names the missing variable of an agent in a run and in a connection test', async () => {
  const root = await createProject({
    agentOptions: ['--env', 'TOKEN=UNSET_SHOP_TOKEN'],
    metrics: { same: EQUALS },
  });

  const run = await runJson(root, ['eval', 'run', 'smoke']);
  expect(run.exitCode).toBe(4);
  expect(run.document).toMatchObject({
    error: {
      // An agent that never started leaves no cleanup to report.
      message: '1 of 1 cases errored.',
      retryable: false,
      details: {
        failing_cases: [
          {
            reason:
              'missing_credentials: UNSET_SHOP_TOKEN is not set. Set it in the environment that runs Tasdiq.',
          },
        ],
      },
    },
  });

  const probe = await runJson(root, ['agent', 'test', 'shop', '--input', 'hi']);
  expect(probe.exitCode).toBe(4);
  expect(probe.document).toMatchObject({
    error: {
      code: 'invocation_failed',
      message:
        'Agent test failed: UNSET_SHOP_TOKEN is not set. Set it in the environment that runs Tasdiq.',
      retryable: false,
      details: { invocation_code: 'missing_credentials' },
    },
  });
});

it('refuses a secret file that other users can open, and says how to repair it', async () => {
  const root = await createProject({ metrics: { same: EQUALS } });
  await writeFile(join(root, 'shop.key'), 'shop-key-19');
  await chmod(join(root, 'shop.key'), 0o644);

  const definition = {
    schema: 'tasdiq.agent',
    id: 'shop',
    name: 'shop',
    transport: {
      kind: 'mapped_cli',
      lifecycle: 'per_case',
      argv: [process.execPath, './agent.mjs'],
      stdout: 'text',
      env: { KEY: { from_file: 'shop.key' } },
    },
  };

  await writeFile(join(root, 'shop.json'), JSON.stringify(definition));

  const replaced = await runJson(root, [
    ...['agent', 'import', 'shop.json', '--type', 'json', '--as', 'shop', '--replace', '--yes'],
  ]);

  expect(replaced.exitCode, JSON.stringify(replaced.document)).toBe(0);

  expect((await runJson(root, ['agent', 'test', 'shop', '--input', 'hi'])).document).toMatchObject({
    error: {
      message:
        'Agent test failed: Other users can open the secret file shop.key. Make it private, for example with chmod 600.',
    },
  });
});
