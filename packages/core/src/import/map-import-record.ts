import {
  CASE_SCHEMA_ID,
  SchemaDecodeError,
  isJsonObject,
  isString,
  parseWithSchema,
  parseWithSchemaSync,
  resolveJsonPointer,
  authoringTestCaseSchema,
  toJsonPointer,
  type DatasetImportMapping,
  type ImportFormat,
  type JsonValue,
  type TestCase,
} from '@tasdiq/contracts';
import * as Schema from 'effect/Schema';

import { contentHash } from '../internal/canonical-json.js';
import {
  createContentCaseId,
  createKeyedCaseId,
  fingerprintCaseContent,
} from './canonical-import.js';
import { importDiagnostic, importLocation } from './import-diagnostics.js';
import type {
  ImportDiagnostic,
  NormalizedImportRow,
  SourceRecord,
  TabularImportRequest,
} from './import-types.js';
import { destinationPointer, splitDestination } from './validate-import-mappings.js';

type CaseIdentityResult = { id: string; source: NormalizedImportRow['identitySource'] };

type NormalizeRecordResult = { diagnostics: ImportDiagnostic[]; row?: NormalizedImportRow };

type JsonObject = SourceRecord['value'];

/** CSV sources name a header; JSON sources are pointers into the record. */
const sourceValue = (record: JsonObject, source: string, format: ImportFormat) => {
  if (format !== 'csv') return resolveJsonPointer(record, source);

  if (!Object.hasOwn(record, source)) return { found: false } as const;

  return { found: true, value: record[source]! } as const;
};

const parseStructuredCsvFields = (
  record: SourceRecord,
  sources: readonly string[],
  diagnostics: ImportDiagnostic[],
): JsonObject => {
  const value = { ...record.value };

  for (const source of sources) {
    const cell = value[source];

    // CSV cells are strings; a non-string cell was already decoded by a repeated --parse-json.
    if (!isString(cell)) continue;

    try {
      value[source] = parseWithSchemaSync(Schema.Json, JSON.parse(cell));
    } catch {
      diagnostics.push(
        importDiagnostic({
          code: 'invalid_cell_json',
          message: 'A structured CSV cell is not valid JSON.',
          hint: 'Repair the cell or remove this --parse-json option.',
          sourceField: source,
          location: record,
        }),
      );
    }
  }

  return value;
};

/** Writes a value at a dotted destination, creating intermediate objects without merging arrays. */
const assignDestination = (target: JsonObject, destination: string, value: JsonValue): void => {
  const segments = splitDestination(destination);
  let current = target;

  for (const segment of segments.slice(0, -1)) {
    const existing = Object.hasOwn(current, segment) ? current[segment] : undefined;

    if (isJsonObject(existing)) {
      current = existing;
      continue;
    }

    const child: JsonObject = {};
    current[segment] = child;
    current = child;
  }

  current[segments.at(-1)!] = value;
};

/** Attributes each validation issue to the most specific mapping that wrote its destination. */
const schemaDiagnostics = (
  issues: SchemaDecodeError['issues'],
  mappings: readonly DatasetImportMapping[],
  record: SourceRecord,
): ImportDiagnostic[] => {
  const mapped = mappings
    .map(({ destination, source }) => ({ destination: destinationPointer(destination), source }))
    .toSorted((left, right) => right.destination.length - left.destination.length);

  return issues.flatMap((issue) => {
    const paths = [issue.path];

    return paths
      .map(toJsonPointer)
      .toSorted()
      .map((destinationPath) => {
        const authored = mapped.find(
          ({ destination }) =>
            destinationPath === destination || destinationPath.startsWith(`${destination}/`),
        );

        return importDiagnostic({
          code: issue.code,
          message: issue.message,
          hint: `Repair this field to match ${CASE_SCHEMA_ID}.`,
          sourceField: authored?.source ?? (destinationPath || '<record>'),
          destinationPath,
          location: record,
        });
      });
  });
};

/**
 * A CSV has no way to leave a field out, so an empty cell means that for the optional fields. JSON
 * can leave a field out, so an empty string there is a value. Tags are a list, written `a,b` or `a;b` unless the cell is JSON.
 */
const readCsvCell = (
  { destination, source }: DatasetImportMapping,
  cell: JsonValue,
  parsedSources: readonly string[] = [],
): JsonValue | undefined => {
  // A column that holds JSON says `""` when it means an empty string.
  if (
    cell === '' &&
    !parsedSources.includes(source) &&
    ['id', 'expected', 'folder', 'tags'].includes(destination)
  )
    return undefined;

  if (destination !== 'tags' || !isString(cell)) return cell;

  return cell
    .split(/[,;]/u)
    .map((tag) => tag.trim())
    .filter((tag) => tag.length > 0);
};

const mapRecord = (
  value: JsonObject,
  record: SourceRecord,
  request: TabularImportRequest,
  diagnostics: ImportDiagnostic[],
): JsonObject => {
  const mappings = request.mappings ?? [];

  if (mappings.length === 0) return value;
  const candidate: JsonObject = {};

  for (const mapping of mappings) {
    const resolved = sourceValue(value, mapping.source, request.format);

    if (resolved.found) {
      const field =
        request.format === 'csv'
          ? readCsvCell(mapping, resolved.value, request.parseJsonSources)
          : resolved.value;

      if (field !== undefined) assignDestination(candidate, mapping.destination, field);
      continue;
    }

    diagnostics.push(
      importDiagnostic({
        code: 'source_field_missing',
        message: `This record has no field at ${mapping.source}.`,
        hint: 'Add the field, or map a field that every record has.',
        sourceField: mapping.source,
        destinationPath: destinationPointer(mapping.destination),
        location: record,
      }),
    );
  }

  return candidate;
};

const resolveSourceKey = (
  value: JsonObject,
  record: SourceRecord,
  request: TabularImportRequest,
  diagnostics: ImportDiagnostic[],
): JsonValue | undefined => {
  if (request.keySource === undefined) return undefined;
  const resolved = sourceValue(value, request.keySource, request.format);

  if (resolved.found) return resolved.value;
  diagnostics.push(
    importDiagnostic({
      code: 'source_key_missing',
      message: 'The stable source key is missing from this record.',
      hint: 'Choose a key present in every imported record.',
      sourceField: request.keySource,
      destinationPath: '/id',
      location: record,
    }),
  );

  return undefined;
};

const caseIdentity = (
  content: Omit<TestCase, 'id'>,
  explicitId: string | undefined,
  sourceKey: JsonValue | undefined,
): CaseIdentityResult => {
  if (explicitId !== undefined) return { id: explicitId, source: 'id' };

  if (sourceKey !== undefined) return { id: createKeyedCaseId(sourceKey), source: 'key' };

  return { id: createContentCaseId(content), source: 'content' };
};

/**
 * Maps one source record onto the case shape, validates it, and assigns its id: an explicit
 * mapped id wins, then the source key, then the case content.
 */
const normalizeRecord = (
  record: SourceRecord,
  request: TabularImportRequest,
): NormalizeRecordResult => {
  const diagnostics: ImportDiagnostic[] = [];
  let value = record.value;

  if (request.format === 'csv') {
    value = parseStructuredCsvFields(record, request.parseJsonSources ?? [], diagnostics);
  }

  const candidate = mapRecord(value, record, request, diagnostics);
  const sourceKey = resolveSourceKey(value, record, request, diagnostics);
  const parsed = parseWithSchema(authoringTestCaseSchema, candidate);

  if (!parsed.ok) {
    diagnostics.push(...schemaDiagnostics(parsed.error.issues, request.mappings ?? [], record));

    return { diagnostics };
  }

  if (diagnostics.length > 0) return { diagnostics };

  const { id: explicitId, ...content } = parsed.value;
  const identity = caseIdentity(content, explicitId, sourceKey);
  const testCase = { ...content, id: identity.id };

  const row: NormalizedImportRow = {
    case: testCase,
    contentFingerprint: fingerprintCaseContent(testCase),
    identitySource: identity.source,
    location: importLocation(record),
  };

  if (sourceKey !== undefined) row.sourceKeyFingerprint = contentHash(sourceKey);

  return { diagnostics, row };
};

export { normalizeRecord };
