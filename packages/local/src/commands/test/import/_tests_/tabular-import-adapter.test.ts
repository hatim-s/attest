import { valueFromExit } from '../../../../internal/effect-exit.js';
import * as Effect from 'effect/Effect';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { CaseImportOptions } from '@attest/contracts';
import { describe, expect, it, onTestFinished } from 'vitest';

import { LocalError } from '../../../../errors/index.js';
import { collectBoundedImportSource, runTabularImportAdapter } from '../tabular-import-adapter.js';

const noStdin = (): AsyncIterable<Uint8Array> => {
  throw new Error('stdin must not be read');
};

/** Runs the adapter and returns the LocalError it must raise. */
const importFailure = async (options: {
  importOptions?: CaseImportOptions;
  readImportStdin?: () => AsyncIterable<string | Uint8Array>;
  source: string;
}): Promise<LocalError> => {
  const error: unknown = await Effect.runPromiseExit(
    runTabularImportAdapter({
      importOptions: options.importOptions ?? {},
      readImportStdin: options.readImportStdin ?? noStdin,
      source: options.source,
      workingDirectory: tmpdir(),
    }),
  )
    .then((exit) => valueFromExit(exit))
    .catch((cause: unknown) => cause);

  if (!(error instanceof LocalError)) throw new Error('Expected a LocalError.');

  return error;
};

const writeSource = async (name: string, contents: string): Promise<string> => {
  const directory = await mkdtemp(join(tmpdir(), 'attest-import-adapter-'));
  onTestFinished(() => rm(directory, { force: true, recursive: true }));
  const path = join(directory, name);
  await writeFile(path, contents);

  return path;
};

describe('runTabularImportAdapter', () => {
  it('reports every JSONL and JSON record error with its physical location', async () => {
    const jsonlSource = await writeSource(
      'cases.jsonl',
      [
        'not-json',
        '',
        '{"input":"ok","extra":true,"slash/key":true,"tilde~key":true}',
        '{"expected":"missing-input"}',
      ].join('\n'),
    );

    const jsonl = await importFailure({ source: jsonlSource });
    expect(jsonl.code).toBe('project_invalid');
    expect(jsonl.details).toMatchObject({
      diagnostics: [
        { line: 1, source_field: '<line>', destination_path: '' },
        { line: 3, source_field: '/extra', destination_path: '/extra' },
        { line: 3, source_field: '/slash~1key', destination_path: '/slash~1key' },
        { line: 3, source_field: '/tilde~0key', destination_path: '/tilde~0key' },
        { line: 4, source_field: '/input', destination_path: '/input' },
      ],
    });

    const jsonSource = await writeSource(
      'cases.json',
      JSON.stringify([{ input: 'ok', extra: true }, { expected: 'missing-input' }]),
    );

    const json = await importFailure({ source: jsonSource });
    expect(json.details).toMatchObject({ diagnostics: [{ row: 1 }, { row: 2 }] });
  });

  it('names each problem with its place once, and each repair once in the hint', async () => {
    const source = await writeSource('cases.csv', 'id,input\na,yes\nb\nc,no,x\n');
    const error = await importFailure({ source });

    expect(error.details).toMatchObject({
      diagnostics: [
        { location: 'row 3', message: 'CSV row has 1 fields but the header has 2.' },
        { location: 'row 4', message: 'CSV row has 3 fields but the header has 2.' },
      ],
    });
    expect(error.hint).toBe('Add or remove delimiters so every row matches the header width.');
  });

  it('rejects malformed UTF-8 and oversized stdin without reading past the limit', async () => {
    const invalid = await importFailure({
      importOptions: { format: 'jsonl' },
      readImportStdin: async function* readInvalidStdin() {
        await Promise.resolve();
        yield new Uint8Array([...new TextEncoder().encode('{"input":"'), 255, 34, 125]);
      },
      source: '-',
    });

    expect(invalid.details).toMatchObject({ diagnostics: [{ code: 'invalid_utf8' }] });

    let consumedPastLimit = false;

    const oversized = await importFailure({
      importOptions: { format: 'jsonl' },
      readImportStdin: async function* readOversizedStdin() {
        await Promise.resolve();
        yield new Uint8Array(6 * 1024 * 1024);
        yield new Uint8Array(6 * 1024 * 1024);
        consumedPastLimit = true;
        yield new Uint8Array([1]);
      },
      source: '-',
    });

    expect(oversized.details).toMatchObject({ diagnostics: [{ code: 'import_size_limit' }] });
    expect(consumedPastLimit).toBe(false);
  });
});

describe('format options', () => {
  it.each([
    ['cases.jsonl', { parse_json: ['/tags'] }, '/import/parse_json'],
    ['cases.json', { parse_json: ['/tags'] }, '/import/parse_json'],
    ['cases.csv', { records_pointer: '/cases' }, '/import/records_pointer'],
  ])(
    'refuses an option that %s cannot use before it opens the file',
    async (source, importOptions, path) => {
      // The file does not exist, so reading it first would report that instead.
      expect(await importFailure({ importOptions, source })).toMatchObject({
        code: 'cli_usage',
        path,
      });
    },
  );
});

describe('collectBoundedImportSource', () => {
  it('stops reading before consuming bytes beyond the hard cap', async () => {
    let consumedPastLimit = false;

    const chunks = async function* sourceChunks(): AsyncGenerator<Uint8Array> {
      await Promise.resolve();
      yield new Uint8Array([1, 2]);
      yield new Uint8Array([3, 4]);
      consumedPastLimit = true;
      yield new Uint8Array([5]);
    };

    await expect(
      Effect.runPromiseExit(collectBoundedImportSource(chunks(), 3)).then((exit) =>
        valueFromExit(exit),
      ),
    ).rejects.toMatchObject({
      diagnostics: [{ code: 'import_size_limit' }],
    });
    expect(consumedPastLimit).toBe(false);
  });
});
