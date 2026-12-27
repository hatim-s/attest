import type { CliWarning } from '@tasdiq/contracts';
import type { TabularImportResult } from '@tasdiq/core';

/** Warns about columns the CSV headers did not map, and about a test that should use a dataset. */
const importWarnings = (
  { counts, ignoredColumns }: TabularImportResult,
  target: 'dataset' | 'test',
): CliWarning[] => [
  ...(ignoredColumns.length === 0
    ? []
    : [
        {
          code: 'columns_ignored',
          message: `Left out these CSV columns: ${ignoredColumns.join(', ')}. Pass --map for every column to import.`,
        },
      ]),
  ...(target === 'test' && counts.read > 100
    ? [
        {
          code: 'direct_case_count_high',
          message: 'More than 100 direct cases were imported; prefer an attached dataset.',
        },
      ]
    : []),
];

export { importWarnings };
