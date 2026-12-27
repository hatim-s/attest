import { once } from 'node:events';
import { createServer } from 'node:http';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { isString } from '@attest/contracts';

import { expect, it } from 'vitest';

import {
  createEmptyProject,
  runCommand,
  runJson,
} from '../../../_tests_/support/cli-test-support.js';

it('shows a bounded output and warns about a fixed request imported from cURL', async () => {
  const message = 'Returned answer '.repeat(100);

  const server = createServer((_request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ answer: message }));
  });

  server.listen(0, '127.0.0.1');

  try {
    await once(server, 'listening');
    const address = server.address();

    if (address === null || isString(address)) throw new Error('Missing loopback port.');

    const root = await createEmptyProject();
    const { port } = address;
    await writeFile(
      join(root, 'fixed.curl'),
      `curl http://127.0.0.1:${port}/reply -H 'Content-Type: application/json' -d '{"prompt":"fixed"}'`,
    );

    const added = await runCommand(root, [
      'agent',
      'import',
      'fixed.curl',
      '--type',
      'curl',
      '--as',
      'fixed',
      '--response-pointer',
      '/answer',
    ]);

    expect(added.exitCode).toBe(0);
    expect(added.output.join('\n')).toContain('case input');

    const result = await runCommand(root, ['agent', 'test', 'fixed', '--input', '"probe"']);

    expect(result.exitCode).toBe(0);
    expect(result.output.join('\n')).toContain('Output: "Returned answer');
    expect(result.output.join('\n')).toContain('case input');
    expect(result.output.join('\n')).not.toContain(message);

    const wrongPointer = await runJson(root, [
      'agent',
      'import',
      'fixed.curl',
      '--type',
      'curl',
      '--as',
      'wrong',
      '--response-pointer',
      '/missing',
    ]);

    expect(wrongPointer.exitCode).toBe(0);

    const failure = await runJson(root, ['agent', 'test', 'wrong']);
    expect(failure.document).toMatchObject({
      ok: false,
      error: { details: { diagnostics: { http_status: 200 }, raw_excerpt: { truncated: false } } },
    });
    expect(JSON.stringify(failure.document)).toContain('/missing');
    expect(JSON.stringify(failure.document)).toContain('Returned answer');

    const human = await runCommand(root, ['agent', 'test', 'wrong']);

    expect(human.errors.join('\n')).toContain('Response excerpt');
    expect(human.errors.join('\n')).toContain('Returned answer');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 35_000);

it('warns in human output when mapped artifacts and an OTLP trace are dropped', async () => {
  const server = createServer((_request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(
      JSON.stringify({
        answer: 'still usable',
        artifacts: [
          { kind: 'inline', path: 'answer.txt', encoding: 'utf8', content: 'still usable' },
        ],
        trace: { resourceSpans: [] },
      }),
    );
  });

  server.listen(0, '127.0.0.1');

  try {
    await once(server, 'listening');
    const address = server.address();

    if (address === null || isString(address)) throw new Error('Missing loopback port.');

    const root = await createEmptyProject();
    await writeFile(
      join(root, 'evidence.curl'),
      `curl http://127.0.0.1:${address.port}/reply -H 'Content-Type: application/json' -d '{"prompt":"fixed"}'`,
    );

    const added = await runJson(root, [
      'agent',
      'import',
      'evidence.curl',
      '--type',
      'curl',
      '--as',
      'evidence',
      '--map-body',
      '/prompt=/message',
      '--response-pointer',
      '/answer',
      '--trace-pointer',
      '/trace',
    ]);

    expect(added.exitCode).toBe(0);

    const result = await runCommand(root, [
      'agent',
      'test',
      'evidence',
      '--input',
      '{"message":"probe"}',
    ]);

    const output = result.output.join('\n');

    expect(result.exitCode).toBe(0);
    expect(output).toContain('Output: "still usable"');
    expect(output).toContain('Mapped HTTP dropped the response artifacts');
    expect(output).toContain('Dropped an OTLP trace');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 20_000);

it('shows native stdout or stderr failures and treats absent commands as nonretryable', async () => {
  const root = await createEmptyProject();

  const nonExecutable = join(root, 'non-executable');
  await writeFile(nonExecutable, '', { mode: 0o600 });

  for (const [id, argv] of [
    ['plain', [process.execPath, '-e', 'console.log("plain agent reply")']],
    ['stderr', [process.execPath, '-e', 'console.error("explained failure"); process.exit(1)']],
    ['missing-script', [process.execPath, 'missing-agent.cjs']],
    ['missing-command', ['attest-command-absent']],
    ['permission-denied', [nonExecutable]],
  ] as const) {
    const flags = id === 'stderr' ? ['--fresh-cwd'] : [];

    const added = await runJson(root, [
      'agent',
      'add',
      id,
      '--argv-json',
      JSON.stringify(argv),
      ...flags,
    ]);

    expect(added.exitCode).toBe(0);
  }

  const plain = await runCommand(root, ['agent', 'test', 'plain']);
  expect(plain.errors.join('\n')).toContain('plain agent reply');
  expect(plain.errors.join('\n')).toContain('attest.agent-invocation');
  expect(plain.errors.join('\n')).toContain('--stdout text');
  expect(plain.errors.join('\n')).not.toContain('fresh temporary directory');

  const explicit = await runJson(root, [
    'agent',
    'add',
    'explicit',
    '--cwd',
    '.',
    '--argv-json',
    JSON.stringify([process.execPath, '-e', 'process.exit(1)']),
  ]);

  expect(explicit.exitCode).toBe(0);

  const explicitProbe = await runCommand(root, ['agent', 'test', 'explicit']);
  expect(explicitProbe.errors.join('\n')).toContain('the folder "." of the project');

  const stderr = await runCommand(root, ['agent', 'test', 'stderr']);
  expect(stderr.errors.join('\n')).toContain('explained failure');
  expect(stderr.errors.join('\n')).toContain('The agent started in a new empty folder.');
  expect(stderr.errors.join('\n')).toContain('without --fresh-cwd');

  const defaultCwd = await runCommand(root, ['agent', 'test', 'missing-command']);
  expect(defaultCwd.errors.join('\n')).toContain('The agent started in the project folder.');

  for (const id of ['missing-script', 'missing-command']) {
    const missing = await runJson(root, ['agent', 'test', id]);

    expect(missing.document).toMatchObject({
      ok: false,
      error: { retryable: false, details: { invocation_code: 'spawn_failed' } },
    });
  }

  const denied = await runJson(root, ['agent', 'test', 'permission-denied']);
  expect(denied.document).toMatchObject({
    ok: false,
    error: { retryable: true, details: { invocation_code: 'spawn_failed' } },
  });
}, 30_000);
