import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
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

/** Writes a trace export with one long answer, so the converted trace is longer than that too. */
const writeLongTraceExport = async (length: number): Promise<string> => {
  const file = join(await temporaryDirectory('attest-long-trace-'), 'export.json');

  const span = {
    traceId: '0'.repeat(31) + '1',
    spanId: '0'.repeat(15) + '1',
    name: 'answer',
    startTimeUnixNano: '1767225600000000000',
    endTimeUnixNano: '1767225601000000000',
    attributes: [{ key: 'answer', value: { stringValue: 'x'.repeat(length) } }],
  };

  await writeFile(file, JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [span] }] }] }));

  return file;
};

it.each(['bun', 'node'])(
  'exits 4 on %s when nobody read the whole answer',
  async (runtime) => {
    const read = (argv: string[], leaves: 'first' | 'midway') =>
      runWithoutReader(runtime, [...argv, '--output', 'json'], leaves);

    // A pipe holds 64 KiB and the reader takes as much before it leaves. Any answer that fits in both
    // could be written to the end, and then the CLI cannot know that nobody read it.
    const longTrace = await writeLongTraceExport(1024 * 1024);

    const [small, large, misuse] = await Promise.all([
      read(['help'], 'first'),
      read(['trace', 'convert', longTrace], 'midway'),
      read(['help', 'unknown'], 'first'),
    ]);

    expect(small).toEqual({ code: 4, errors: '' });
    expect(large).toEqual({ code: 4, errors: '' });
    // A command that failed anyway keeps its own code.
    expect(misuse).toEqual({ code: 2, errors: '' });
  },
  25_000,
);
