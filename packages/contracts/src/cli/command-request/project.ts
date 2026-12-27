import * as Schema from 'effect/Schema';

import { mutationRequestSchema } from './envelope.js';

const projectInitRequestSchema = mutationRequestSchema('project.init', {
  directory: Schema.optional(Schema.NonEmptyString),
  name: Schema.optional(Schema.NonEmptyString),
});

const projectSyncRequestSchema = mutationRequestSchema('project.sync', {});

export { projectSyncRequestSchema, projectInitRequestSchema };
