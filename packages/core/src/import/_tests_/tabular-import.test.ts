import { parseWithSchemaSync, testCaseSchema } from '@attest/contracts';
import * as Schema from 'effect/Schema';
import { readFileSync } from 'node:fs';

import type { DatasetImportMapping, TestCase } from '@attest/contracts';
import { describe, expect, it } from 'vitest';

import { createContentCaseId, createKeyedCaseId } from '../canonical-import.js';
import {
  TabularImportError,
  type ImportDiagnostic,
  type TabularImportRequest,
} from '../import-types.js';
import { importTabularCases } from '../tabular-import.js';

const fixture = (name: string): Uint8Array =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url));

const mappings = (format: 'csv' | 'json' | 'jsonl'): DatasetImportMapping[] => {
  const source = (field: string): string => (format === 'csv' ? field : `/${field}`);

  return [
    { destination: 'id', source: source('external_id') },
    { destination: 'input.question', source: source('prompt') },
    { destination: 'expected.answer', source: source('ideal') },
    { destination: 'params.locale', source: source('locale') },
    { destination: 'tags', source: source('tags') },
  ];
};

const diagnosticsFrom = (callback: () => void): readonly ImportDiagnostic[] => {
  try {
    callback();
  } catch (error: unknown) {
    if (error instanceof TabularImportError) return error.diagnostics;
    throw error;
  }

  throw new Error('Expected tabular import to fail.');
};

describe('tabular import golden formats', () => {
  const expected = parseWithSchemaSync(
    Schema.Array(testCaseSchema),
    JSON.parse(new TextDecoder().decode(fixture('mapped.golden.json'))),
  );

  it.each([
    ['csv', 'mapped.csv'],
    ['json', 'mapped.json'],
    ['jsonl', 'mapped.jsonl'],
  ] as const)('maps the complete %s fixture to one canonical case shape', (format, name) => {
    const options: Pick<TabularImportRequest, 'parseJsonSources' | 'recordsPointer'> = {};

    if (format === 'csv') options.parseJsonSources = ['tags'];

    if (format === 'json') options.recordsPointer = '/payload/rows';

    const result = importTabularCases({
      format,
      mappings: mappings(format),
      source: fixture(name),
      ...options,
    });

    expect(result.cases).toEqual(expected);
    expect(result.counts).toEqual({ inserted: 2, read: 2, skipped: 0, updated: 0 });
    expect(result.preview).toHaveLength(2);
    expect(result.preview[0]).toEqual({
      id: 'refund-1',
      input: { question: '<redacted:string>' },
      expected: { answer: '<redacted:string>' },
      params: { locale: '<redacted:string>' },
      tags: ['<redacted:string>'],
    });
  });
});

describe('tabular import validation and identity', () => {
  it('aggregates malformed JSONL and normalized-row diagnostics in physical order', () => {
    const diagnostics = diagnosticsFrom(() =>
      importTabularCases({
        format: 'jsonl',
        source: '{"input":"ok"}\nnot-json\n{"expected":"missing input"}\n{"input":}\n',
      }),
    );

    expect(diagnostics.map(({ code, line }) => ({ code, line }))).toEqual([
      { code: 'invalid_json', line: 2 },
      { code: 'MissingKey', line: 3 },
      { code: 'invalid_json', line: 4 },
    ]);
  });

  it('keeps unkeyed ids move-stable and excludes tags and metric overrides', () => {
    const logical = { input: { prompt: 'same' }, expected: 1, params: { locale: 'en' } };

    const first = importTabularCases({
      format: 'json',
      source: JSON.stringify([{ ...logical, tags: ['one'] }]),
    });

    const second = importTabularCases({
      format: 'jsonl',
      source: `${JSON.stringify({
        ...logical,
        tags: ['two'],
        folder: 'billing/refunds',
        metric_overrides: [{ metric_id: 'quality', threshold: 0.8 }],
      })}\n`,
    });

    expect(first.cases[0]!.id).toBe(second.cases[0]!.id);
    expect(second.cases[0]!.folder).toBe('billing/refunds');
    expect(first.cases[0]!.id).toBe(createContentCaseId(first.cases[0]!));
  });

  it('preserves sibling nested mappings and rejects prototype-mutating destinations', () => {
    const mapped = importTabularCases({
      format: 'json',
      mappings: [
        { destination: 'input.question', source: '/question' },
        { destination: 'input.context', source: '/context' },
      ],
      source: '[{"question":"where","context":"billing"}]',
    });

    expect(mapped.cases[0]?.input).toEqual({ question: 'where', context: 'billing' });

    const diagnostics = diagnosticsFrom(() =>
      importTabularCases({
        format: 'json',
        mappings: [{ destination: 'input.__proto__.polluted', source: '/value' }],
        source: '[{"value":true}]',
      }),
    );

    expect(diagnostics).toContainEqual(
      expect.objectContaining({ code: 'mapping_destination_unsafe' }),
    );
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
  });

  it('keeps two ids with the same content apart, and rejects a repeat without an id', () => {
    const twins = [
      { id: 'first', input: 'same' },
      { id: 'second', input: 'same' },
    ];

    const imported = importTabularCases({
      existingCases: [{ id: 'existing', input: 'same' }],
      format: 'json',
      source: JSON.stringify(twins),
    });

    expect(imported.cases.map(({ id }) => id)).toEqual(['existing', 'first', 'second']);

    const source = JSON.stringify([...twins, { input: 'same' }]);
    expect(diagnosticsFrom(() => importTabularCases({ format: 'json', source }))).toMatchObject([
      { code: 'duplicate_content', row: 3 },
    ]);
  });

  it('enforces byte and row limits before mapping any record', () => {
    expect(
      diagnosticsFrom(() =>
        importTabularCases({ format: 'json', limits: { maxBytes: 2 }, source: '[] ' }),
      ),
    ).toMatchObject([{ code: 'import_size_limit' }]);
    expect(
      diagnosticsFrom(() =>
        importTabularCases({
          format: 'jsonl',
          limits: { maxRows: 2 },
          source: '{"input":1}\n{"input":2}\n{"input":3}\n{"input":}\n',
        }),
      ),
    ).toMatchObject([{ code: 'import_row_limit' }]);
  });

  it('reports malformed CSV headers, row widths, and quotes', () => {
    const csvDiagnostics = (source: string) =>
      diagnosticsFrom(() =>
        importTabularCases({
          format: 'csv',
          mappings: [{ destination: 'input', source: 'prompt' }],
          source,
        }),
      );

    expect(csvDiagnostics('prompt,prompt\na,b,c\n').map(({ code }) => code)).toEqual([
      'duplicate_csv_header',
      'csv_column_count',
    ]);
    expect(csvDiagnostics('prompt\nabc"def\n')).toMatchObject([{ code: 'malformed_csv', line: 2 }]);
  });

  it('preserves an explicit empty CSV field without counting blank lines against the row limit', () => {
    const result = importTabularCases({
      format: 'csv',
      limits: { maxRows: 1 },
      mappings: [{ destination: 'input', source: 'prompt' }],
      source: 'prompt\r\n\r\n""\r\n\r\n',
    });

    expect(result.cases).toMatchObject([{ input: '' }]);
    expect(result.counts.read).toBe(1);
  });

  it('keeps an empty text that a JSON column spells out', () => {
    const result = importTabularCases({
      format: 'csv',
      mappings: [
        { destination: 'input', source: 'q' },
        { destination: 'expected', source: 'a' },
      ],
      parseJsonSources: ['a'],
      source: 'q,a\nsay nothing,""""""\n',
    });

    expect(result.cases).toMatchObject([{ input: 'say nothing', expected: '' }]);
  });

  it('reports authored mapping provenance without exposing source record values', () => {
    const diagnostics = diagnosticsFrom(() =>
      importTabularCases({
        format: 'csv',
        mappings: [{ destination: 'params', source: 'parameters' }],
        source: 'parameters,secret\nnot-an-object,private-prompt\n',
      }),
    );

    expect(diagnostics).toContainEqual(
      expect.objectContaining({ destination_path: '/params', row: 2, source_field: 'parameters' }),
    );
    expect(JSON.stringify(diagnostics)).not.toContain('private-prompt');
    expect(diagnostics.every((entry) => !Object.hasOwn(entry, 'value'))).toBe(true);
  });
});

describe('CSV columns and empty sources', () => {
  const csv = (source: string, mappings?: { destination: string; source: string }[]) =>
    importTabularCases({ format: 'csv', mappings, source });

  it('maps the columns named like case fields and names the ones it ignores', () => {
    const result = csv('id,input,expected,tags,folder,note\nfirst,hi,HI,"a, b",greet,x\n,yo,,,,\n');

    expect(result.cases).toMatchObject([
      { id: 'first', input: 'hi', expected: 'HI', tags: ['a', 'b'], folder: 'greet' },
      { input: 'yo' },
    ]);
    expect(Object.keys(result.cases[1] ?? {}).toSorted()).toEqual(['id', 'input']);
    expect(result.ignoredColumns).toEqual(['note']);
  });

  it.each([
    ['Question,Answer\na,b\n', undefined, 'Pass --map input=Question --map expected=Answer.'],
    ['text\na\n', undefined, 'Pass --map input=<column>.'],
    ['Question\na\nb\n', [{ destination: 'input', source: 'question' }], 'Did you mean Question?'],
    [
      'Question,Prompt,Answer\na,b,c\n',
      undefined,
      'The input could be Question or Prompt. Pass --map input=<column> --map expected=Answer.',
    ],
  ])('says once which --map flags fit the header of %j', (source, mappings, hint) => {
    const diagnostics = diagnosticsFrom(() => csv(source, mappings));

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.hint).toContain(hint);
  });

  it.each([
    ['csv', 'input\n'],
    ['json', '[]'],
    ['jsonl', '\n'],
  ] as const)('rejects a %s source without cases', (format, source) => {
    expect(diagnosticsFrom(() => importTabularCases({ format, source }))).toMatchObject([
      { code: 'no_records' },
    ]);
  });
});

describe('tabular import reconciliation policies', () => {
  const existing: TestCase[] = [
    { id: 'keep-first', input: 'old' },
    { id: 'absent-source', input: 'preserved' },
  ];

  it('requires an explicit conflict policy for append and supports skip/update in place', () => {
    const source = '[{"id":"keep-first","input":"new"}]';
    expect(
      diagnosticsFrom(() =>
        importTabularCases({ existingCases: existing, format: 'json', source }),
      ),
    ).toMatchObject([{ code: 'existing_case_conflict' }]);

    const skipped = importTabularCases({
      existingCases: existing,
      format: 'json',
      onConflict: 'skip',
      source,
    });

    expect(skipped.cases).toEqual(existing);
    expect(skipped.counts.skipped).toBe(1);

    const updated = importTabularCases({
      existingCases: existing,
      format: 'json',
      onConflict: 'update',
      source,
    });

    expect(updated.cases).toEqual([
      { id: 'keep-first', input: 'new' },
      { id: 'absent-source', input: 'preserved' },
    ]);
  });

  it('records within-import dedupe skips and reports the actual matched identity', () => {
    const deduped = importTabularCases({
      dedupe: 'content',
      format: 'jsonl',
      source: '{"id":"first","input":"same"}\n{"id":"second","input":"same"}\n',
    });

    expect(deduped.decisions).toContainEqual({
      action: 'skip',
      case_id: 'first',
      line: 2,
      matched_by: 'content',
    });

    const updated = importTabularCases({
      existingCases: [{ id: 'same', input: 'old' }],
      format: 'json',
      keySource: '/external',
      mappings: [
        { destination: 'id', source: '/id' },
        { destination: 'input', source: '/input' },
      ],
      onConflict: 'update',
      source: '[{"id":"same","external":"unrelated","input":"new"}]',
    });

    expect(updated.decisions).toContainEqual({
      action: 'update',
      case_id: 'same',
      matched_by: 'id',
      row: 1,
    });
  });

  it('applies collision contexts only when imported tags satisfy the target attachment filter', () => {
    const collisionCases = [{ id: 'collision-id', input: 'direct' }];

    const allowed = importTabularCases({
      collisionContexts: [{ cases: collisionCases, requiredTags: ['billing'] }],
      format: 'json',
      source: '[{"id":"collision-id","input":"dataset","tags":["support"]}]',
    });

    expect(allowed.counts.inserted).toBe(1);
    expect(
      diagnosticsFrom(() =>
        importTabularCases({
          collisionContexts: [{ cases: collisionCases, requiredTags: ['billing'] }],
          format: 'json',
          source: '[{"id":"collision-id","input":"dataset","tags":["billing"]}]',
        }),
      ),
    ).toMatchObject([{ code: 'resolved_case_collision' }]);
  });

  it('uses an explicit source key for stable updates and never deletes absent rows', () => {
    const mapping: DatasetImportMapping[] = [{ destination: 'input', source: '/prompt' }];

    const first = importTabularCases({
      format: 'json',
      keySource: '/external_id',
      mappings: mapping,
      source: '[{"external_id":"one","prompt":"old"}]',
    });

    const stableId = createKeyedCaseId('one');
    expect(first.cases[0]!.id).toBe(stableId);

    const updated = importTabularCases({
      existingCases: [...first.cases, { id: 'absent-source', input: 'preserved' }],
      format: 'json',
      keySource: '/external_id',
      mappings: mapping,
      source: '[{"external_id":"one","prompt":"new"},{"external_id":"two","prompt":"added"}]',
      onConflict: 'update',
    });

    expect(updated.cases).toEqual([
      { id: stableId, input: 'new' },
      { id: 'absent-source', input: 'preserved' },
      { id: createKeyedCaseId('two'), input: 'added' },
    ]);
    expect(updated.counts).toEqual({ inserted: 1, read: 2, skipped: 0, updated: 1 });
  });

  it('rejects an update of cases that have no identity of their own', () => {
    expect(
      diagnosticsFrom(() =>
        importTabularCases({
          format: 'json',
          onConflict: 'update',
          source: '[{"input":"value"}]',
        }),
      ),
    ).toMatchObject([{ code: 'case_identity_required' }]);
  });
});
