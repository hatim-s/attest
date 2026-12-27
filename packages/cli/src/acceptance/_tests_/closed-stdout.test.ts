import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

import { temporaryDirectory } from '../../_tests_/support/cli-test-support.js';

const entry = fileURLToPath(new URL('../../../dist/cli.js', import.meta.url));

/** Runs the built CLI while the reader of stdout leaves at the given moment. */
const runWithoutReader = async (runtime: string, argv: string[], leaves: 'first' | 'midway') => {
  const child = spawn(runtime, [entry, ...argv], {
    env: { ...process.env, ATTEST_HOME: await temporaryDirectory('attest-closed-stdout-') },
    stdio: 'pipe',
    timeout: 20_000,
  });

  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });

  let errors = '';
  child.stderr.on('data', (chunk: Buffer) => {
    errors += chunk.toString();
  });

  if (leaves === 'midway') await once(child.stdout, 'data');
  child.stdout.destroy();

  return { code: await exited, errors };
};

it.each(['bun', 'node'])(
  'exits 4 on %s when nobody read the whole answer',
  async (runtime) => {
    const read = (argv: string[], leaves: 'first' | 'midway') =>
      runWithoutReader(runtime, [...argv, '--output', 'json'], leaves);

    // The schema is larger than a pipe holds, so the reader can leave in the middle of it.
    const [small, large, misuse] = await Promise.all([
      read(['help'], 'first'),
      read(['schema', 'print', 'attest.command-request'], 'midway'),
      read(['help', 'unknown'], 'first'),
    ]);

    expect(small).toEqual({ code: 4, errors: '' });
    expect(large).toEqual({ code: 4, errors: '' });
    // A command that failed anyway keeps its own code.
    expect(misuse).toEqual({ code: 2, errors: '' });
  },
  25_000,
);
