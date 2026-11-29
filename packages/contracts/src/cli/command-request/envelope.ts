import * as Schema from 'effect/Schema';

import { sha256Schema } from '../../project/shared.js';
import { COMMAND_REQUEST_SCHEMA_ID } from '../../schema/identifiers.js';

/** Identifies a --from-json document; the only envelope field read-only commands accept. */
const requestSchemaField = { schema: Schema.Literal(COMMAND_REQUEST_SCHEMA_ID) };

/** Adds the write controls shared by every project mutation. */
const mutationRequestFields = <Command extends string>(command: Command) => ({
  ...requestSchemaField,
  dry_run: Schema.optional(Schema.Boolean),
  yes: Schema.optional(Schema.Boolean),
  if_project_hash: Schema.optional(sha256Schema),
  command: Schema.Literal(command),
});

/** Builds a strict authoring request with its command discriminator and mutation fields. */
const mutationRequestSchema = <Command extends string, const Fields extends Schema.Struct.Fields>(
  command: Command,
  fields: Fields,
) => Schema.Struct({ ...mutationRequestFields(command), ...fields });

export { mutationRequestFields, mutationRequestSchema, requestSchemaField };
