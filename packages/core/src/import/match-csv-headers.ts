import type { DatasetImportMapping } from '@tasdiq/contracts';

import { importDiagnostic } from './import-diagnostics.js';
import type { ImportDiagnostic } from './import-types.js';

/** Case fields a column can fill, each with the other headers people use for it. */
const FIELD_HEADERS = [
  { destination: 'id', aliases: ['external_id', 'case_id'] },
  { destination: 'input', aliases: ['prompt', 'question'] },
  { destination: 'expected', aliases: ['ideal', 'answer', 'expected_output'] },
  { destination: 'folder', aliases: [] },
  { destination: 'tags', aliases: [] },
];

/** Maps the columns named exactly like a case field. Without an `input` column it maps nothing. */
const matchCsvHeaders = (headers: readonly string[]): DatasetImportMapping[] =>
  headers.includes('input')
    ? FIELD_HEADERS.flatMap(({ destination }) =>
        headers.includes(destination) ? [{ destination, source: destination }] : [],
      )
    : [];

/**
 * Finds the columns that only resemble a case field, such as `Question`. A column named like the
 * field itself, ignoring case, is the only candidate.
 */
const resemblingColumns = (headers: readonly string[]) =>
  FIELD_HEADERS.map(({ destination, aliases }) => {
    const named = (names: readonly string[]) =>
      headers.filter((header) => names.includes(header.trim().toLowerCase()));

    const exact = named([destination]);

    return { destination, columns: exact.length > 0 ? exact : named(aliases) };
  });

/** Guesses a mapping for every case field that exactly one column resembles. */
const suggestCsvMappings = (headers: readonly string[]): DatasetImportMapping[] =>
  resemblingColumns(headers).flatMap(({ columns, destination }) => {
    const [source] = columns;

    return source === undefined || columns.length > 1 ? [] : [{ destination, source }];
  });

/** Explains which `--map` flags a CSV without a recognized `input` column needs. */
const missingCsvMapping = (headers: readonly string[]): ImportDiagnostic => {
  const guesses = resemblingColumns(headers);

  const choices = guesses
    .filter(({ columns }) => columns.length > 1)
    .map(({ columns, destination }) => `The ${destination} could be ${columns.join(' or ')}. `);

  const flags = guesses
    .filter(({ columns, destination }) => columns.length > 0 || destination === 'input')
    .map(({ columns: [first = '<column>', ...others], destination }) =>
      others.length > 0 ? `--map ${destination}=<column>` : `--map ${destination}=${first}`,
    );

  return importDiagnostic({
    code: 'mapping_required',
    message: 'The CSV has no `input` column, so Tasdiq does not know which column holds the input.',
    hint: `Columns: ${headers.join(', ')}. ${choices.join('')}Pass ${flags.join(' ')}.`,
    sourceField: '<header>',
  });
};

/** Checks every named column once against the header, instead of once for each row. */
const validateCsvColumns = (
  headers: readonly string[],
  mappings: readonly DatasetImportMapping[],
  otherSources: readonly string[],
): ImportDiagnostic[] => {
  const hint = (source: string): string => {
    const sameLetters = headers.find((header) => header.toLowerCase() === source.toLowerCase());
    const columns = `Columns: ${headers.join(', ')}.`;

    return sameLetters === undefined ? columns : `Did you mean ${sameLetters}? ${columns}`;
  };

  return [...new Set([...mappings.map(({ source }) => source), ...otherSources])].flatMap(
    (source) =>
      headers.includes(source)
        ? []
        : [
            importDiagnostic({
              code: 'source_field_missing',
              message: `The CSV has no column named ${source}.`,
              hint: hint(source),
              sourceField: source,
              destinationPath: '',
            }),
          ],
  );
};

export { matchCsvHeaders, missingCsvMapping, suggestCsvMappings, validateCsvColumns };
