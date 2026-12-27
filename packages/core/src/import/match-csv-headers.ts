import type { DatasetImportMapping } from '@attest/contracts';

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

/** Guesses a mapping from headers that only resemble case fields, such as `Question`. */
const suggestCsvMappings = (headers: readonly string[]): DatasetImportMapping[] =>
  FIELD_HEADERS.flatMap(({ destination, aliases }) => {
    const source = [destination, ...aliases]
      .map((name) => headers.find((header) => header.trim().toLowerCase() === name))
      .find((header) => header !== undefined);

    return source === undefined ? [] : [{ destination, source }];
  });

const mapFlags = (mappings: readonly DatasetImportMapping[]): string =>
  mappings.map(({ destination, source }) => `--map ${destination}=${source}`).join(' ');

/** Explains which `--map` flags a CSV without a recognized `input` column needs. */
const missingCsvMapping = (headers: readonly string[]): ImportDiagnostic => {
  const suggestions = suggestCsvMappings(headers);

  const flags = suggestions.some(({ destination }) => destination === 'input')
    ? mapFlags(suggestions)
    : '--map input=<column>';

  return importDiagnostic({
    code: 'mapping_required',
    message: 'The CSV has no `input` column, so Attest does not know which column holds the input.',
    hint: `Columns: ${headers.join(', ')}. Pass ${flags}.`,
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
    const reversed = mappings.find(
      (mapping) => mapping.source === source && headers.includes(mapping.destination),
    );

    if (reversed !== undefined) {
      return `The mapping is reversed. Pass --map ${reversed.source}=${reversed.destination}.`;
    }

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
