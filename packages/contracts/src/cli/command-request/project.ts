import * as Schema from 'effect/Schema';

import { displayNameSchema } from '../../project/shared.js';

import { mutationRequestSchema } from './envelope.js';

const projectInitRequestSchema = mutationRequestSchema('project.init', {
  directory: Schema.optional(Schema.NonEmptyString),
  name: Schema.optional(displayNameSchema),
});

const projectUnlockRequestSchema = mutationRequestSchema('project.unlock', {
  stale: Schema.Literal(true),
});

const projectSyncRequestSchema = mutationRequestSchema('project.sync', {});

export { projectSyncRequestSchema, projectInitRequestSchema, projectUnlockRequestSchema };
