import * as Schema from 'effect/Schema';

import { mutationRequestSchema, requestSchemaField } from './envelope.js';
import { metricResourceSchema } from '../../project/resources/metric.js';
import { displayNameSchema, resourceIdSchema } from '../../project/shared.js';

const metricAddRequestSchema = mutationRequestSchema('metric.add', {
  metric: metricResourceSchema,
  replace: Schema.optional(Schema.Boolean),
});

const metricImportRequestSchema = mutationRequestSchema('metric.import', {
  source: Schema.NonEmptyString,
  replace: Schema.optional(Schema.Boolean),
  source_type: Schema.Literal('json'),
  metric_id: resourceIdSchema,
  name: Schema.optional(displayNameSchema),
});

const metricTestRequestSchema = Schema.Struct({
  ...requestSchemaField,
  command: Schema.Literal('metric.test'),
  metric_id: resourceIdSchema,
  fixture: Schema.NonEmptyString,
});

const metricRenameRequestSchema = mutationRequestSchema('metric.rename', {
  metric_id: resourceIdSchema,
  new_id: resourceIdSchema,
});

const metricRemoveRequestSchema = mutationRequestSchema('metric.remove', {
  metric_id: resourceIdSchema,
  detach: Schema.optional(Schema.Boolean),
});

export {
  metricAddRequestSchema,
  metricImportRequestSchema,
  metricRemoveRequestSchema,
  metricRenameRequestSchema,
  metricTestRequestSchema,
};
