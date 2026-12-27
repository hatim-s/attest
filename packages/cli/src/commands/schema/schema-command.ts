import {
  CONTRACT_JSON_SCHEMAS,
  isJsonValue,
  redactTyped,
  serializeContractSchema,
  type JsonValue,
} from '@tasdiq/contracts';
import { didYouMean, findTypos } from '@tasdiq/local';

import { TasdiqCliError } from '../../errors/cli-error.js';

type SchemaListItem = {
  id: string;
  file: string;
  /** The `schema` or `protocol` value in its documents, when several schemas share that value. */
  document_id?: string;
};

type SchemaListResult = { resource_type: 'schema'; items: SchemaListItem[] };

type SchemaPrintResult = SchemaListItem & { schema: JsonValue };

const LIST_HINT = 'Run `tasdiq schema list` to see every id.';

/** Every contract schema under the id `schema print` accepts, sorted by that id. */
const listSchemas = (): SchemaListItem[] =>
  [...CONTRACT_JSON_SCHEMAS]
    .map(([file, { documentId }]) => {
      const item: SchemaListItem = { id: `tasdiq.${file.replace(/\.json$/u, '')}`, file };

      return documentId === undefined ? item : { ...item, document_id: documentId };
    })
    .sort((left, right) => left.id.localeCompare(right.id));

const runSchemaListCommand = (): SchemaListResult => ({
  resource_type: 'schema',
  items: listSchemas(),
});

/**
 * Finds one schema by `tasdiq.agent`, `agent.json` or `agent`. An id that a document carries also
 * works, unless several schemas share it.
 */
const findSchema = (name: string): SchemaListItem => {
  const schemas = listSchemas();
  const id = `tasdiq.${name.replace(/^tasdiq\./u, '').replace(/\.json$/u, '')}`;
  const exact = schemas.find((schema) => schema.id === id);

  if (exact !== undefined) return exact;
  const [shared, ...others] = schemas.filter((schema) => schema.document_id === name);

  if (shared !== undefined && others.length === 0) return shared;

  if (shared !== undefined) {
    const ids = [shared, ...others].map((schema) => schema.id);

    throw new TasdiqCliError('cli_usage', `${name} documents have ${ids.length} schemas.`, {
      path: '<schema-id>',
      hint: `Print one of them: ${ids.join(', ')}.`,
      details: { schema_ids: ids },
    });
  }

  const suggestions = findTypos(id, schemas, (schema) => schema.id).map((schema) => schema.id);

  throw new TasdiqCliError('resource_not_found', `There is no schema ${redactTyped(name)}.`, {
    path: '<schema-id>',
    hint: `${didYouMean(suggestions.slice(0, 1))}${LIST_HINT}`,
  });
};

/** Reads one generated schema. */
const runSchemaPrintCommand = (name: string): SchemaPrintResult => {
  const item = findSchema(name);
  const schema: unknown = JSON.parse(serializeContractSchema(item.file));

  if (!isJsonValue(schema)) throw new Error('Generated JSON Schema contains a non-JSON value.');

  return { ...item, schema };
};

/** Prints one id per line, with the id its documents carry when that one differs. */
const renderSchemaList = ({ items }: SchemaListResult): string =>
  items
    .map(
      ({ document_id, id }) =>
        `  ${id}${document_id === undefined ? '' : `  (documents say ${document_id})`}`,
    )
    .join('\n');

/** Prints the schema document itself, indented for reading. */
const renderSchemaPrint = (result: SchemaPrintResult): string =>
  JSON.stringify(result.schema, undefined, 2);

export { renderSchemaList, renderSchemaPrint, runSchemaListCommand, runSchemaPrintCommand };
