import * as Effect from 'effect/Effect';
import { run as executeB1 } from '../../store/_tests_/b1-fixture.js';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { runTraceConvertCommand } from '../run-trace-convert-command.js';

const directories: string[] = [];

const traceId = '00112233445566778899aabbccddeeff';

/** Creates the smallest valid OTLP/HTTP JSON export accepted by the converter. */
const createExport = () => ({
  resourceSpans: [
    {
      scopeSpans: [
        {
          spans: [
            {
              traceId,
              spanId: '0011223344556677',
              parentSpanId: '',
              name: 'agent.run',
              startTimeUnixNano: '1786059000000000000',
              endTimeUnixNano: '1786059001000000000',
              status: { code: 1 },
            },
          ],
        },
      ],
    },
  ],
});

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map(async (directory) => rm(directory, { recursive: true })),
  );
});

describe('runTraceConvertCommand', () => {
  it('preserves converter diagnostics for malformed, ambiguous, and missing traces', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'tasdiq-trace-convert-'));
    directories.push(directory);
    const path = join(directory, 'export.jsonl');

    const convert = (traceId?: string) =>
      runTraceConvertCommand({ inputPath: path, traceId, workingDirectory: directory });

    const failure = async (traceId?: string) => {
      const result = await executeB1(Effect.result(convert(traceId)));

      if (result._tag !== 'Failure') throw new Error('Expected trace conversion to fail.');
      expect(result.failure.code).toBe('trace_convert_failed');

      return result.failure.message;
    };

    await writeFile(path, '{}');
    await expect(failure()).resolves.toContain('resourceSpans');

    const other = '11223344556677889900aabbccddeeff';
    const fixture = JSON.stringify(createExport());

    await writeFile(path, `${fixture}\n${fixture.replace(traceId, other)}\n`);
    await expect(failure()).resolves.toContain(`${traceId}, ${other}). Pass --trace-id`);
    await expect(failure('a'.repeat(32))).resolves.toContain('was not present');
    await expect(executeB1(convert(other))).resolves.toMatchObject({
      trace: { trace_id: other, spans: [{ name: 'agent.run' }] },
    });
  });

  it('renders stdout JSON and guards file overwrites', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'tasdiq-trace-convert-'));
    directories.push(directory);
    await writeFile(join(directory, 'trace.json'), JSON.stringify(createExport()));

    const stdout = await executeB1(
      runTraceConvertCommand({
        inputPath: 'trace.json',
        workingDirectory: directory,
      }),
    );

    expect(JSON.parse(stdout.json)).toMatchObject({
      trace_id: traceId,
      spans: [{ kind: 'agent' }],
    });

    const written = await executeB1(
      runTraceConvertCommand({
        inputPath: 'trace.json',
        outputPath: 'converted/trace.json',
        workingDirectory: directory,
      }),
    );

    await expect(readFile(written.outputPath ?? '', 'utf8')).resolves.toBe(written.json);
    await expect(
      executeB1(
        runTraceConvertCommand({
          inputPath: 'trace.json',
          outputPath: 'converted/trace.json',
          workingDirectory: directory,
        }),
      ),
    ).rejects.toMatchObject({ code: 'output_exists', path: '--output-file' });
  });

  it.each([
    ['no spans', { resourceSpans: [] }],
    ['no export', {}],
  ])('reports a file with %s as a failed conversion', async (_, document) => {
    const directory = await mkdtemp(join(tmpdir(), 'tasdiq-trace-empty-'));
    directories.push(directory);
    await writeFile(join(directory, 'trace.json'), JSON.stringify(document));

    await expect(
      executeB1(runTraceConvertCommand({ inputPath: 'trace.json', workingDirectory: directory })),
    ).rejects.toMatchObject({
      code: 'trace_convert_failed',
      path: '<input>',
      details: { file: 'trace.json' },
    });
  });
});
