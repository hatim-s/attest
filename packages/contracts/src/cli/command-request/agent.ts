import { positiveIntegerSchema } from '../../schema/scalars.js';
import * as Schema from 'effect/Schema';

import { mutationRequestFields, mutationRequestSchema, requestSchemaField } from './envelope.js';
import {
  agentEvidenceLimitsSchema,
  agentResourceSchema,
  agentTimeoutPolicySchema,
} from '../../project/resources/agent.js';
import {
  responseExtractionSchema,
  streamFormatSchema,
} from '../../project/resources/agent-transports.js';
import {
  displayNameSchema,
  jsonPointerSchema,
  checkPollingSchedule,
  environmentNameSchema,
  pollingStatusFields,
  resourceIdSchema,
  retryPolicySchema,
} from '../../project/shared.js';

const agentAddRequestSchema = mutationRequestSchema('agent.add', {
  agent: agentResourceSchema,
  replace: Schema.optional(Schema.Boolean),
});

/** Encodes the optional asynchronous polling mapping selected during one cURL import. */
const curlPollingImportSchema = Schema.Struct({
  ...pollingStatusFields(Schema.NonEmptyString),
  minimum_interval_ms: positiveIntegerSchema,
  maximum_interval_ms: positiveIntegerSchema,
}).check(checkPollingSchedule);

const agentImportFields = {
  ...mutationRequestFields('agent.import'),
  source: Schema.NonEmptyString,
  replace: Schema.optional(Schema.Boolean),
  agent_id: resourceIdSchema,
  name: Schema.optional(displayNameSchema),
};

const curlImportFields = {
  ...agentImportFields,
  source_type: Schema.Literal('curl'),
  placeholders: Schema.optional(
    Schema.Array(
      Schema.Struct({
        target_pointer: jsonPointerSchema,
        input_pointer: jsonPointerSchema,
      }),
    ),
  ),
  header_env: Schema.optional(Schema.Record(Schema.String, environmentNameSchema)),
  bearer_env: Schema.optional(environmentNameSchema),
  query_env: Schema.optional(Schema.Record(Schema.String, environmentNameSchema)),
  allow_literals: Schema.optional(Schema.Array(Schema.NonEmptyString)),
  timeouts: Schema.optional(agentTimeoutPolicySchema),
  retry: Schema.optional(retryPolicySchema),
  limits: Schema.optional(agentEvidenceLimitsSchema),
};

const agentImportRequestSchema = Schema.Union([
  Schema.Struct({ ...agentImportFields, source_type: Schema.Literal('json') }),
  Schema.Struct({ ...curlImportFields, extraction: responseExtractionSchema }),
  Schema.Struct({
    ...curlImportFields,
    extraction: responseExtractionSchema,
    polling: curlPollingImportSchema,
  }),
  Schema.Struct({ ...curlImportFields, stream_format: streamFormatSchema }),
]);

const agentRenameRequestSchema = mutationRequestSchema('agent.rename', {
  agent_id: resourceIdSchema,
  new_id: resourceIdSchema,
});

const agentRemoveRequestSchema = mutationRequestSchema('agent.remove', {
  agent_id: resourceIdSchema,
  cascade: Schema.optional(Schema.Boolean),
});

const agentTestRequestSchema = Schema.Struct({
  ...requestSchemaField,
  command: Schema.Literal('agent.test'),
  agent_id: resourceIdSchema,
  input: Schema.Json,
  record: Schema.optional(Schema.Boolean),
});

export {
  agentAddRequestSchema,
  agentImportRequestSchema,
  agentRemoveRequestSchema,
  agentRenameRequestSchema,
  agentTestRequestSchema,
};
