import * as Schema from 'effect/Schema';

import {
  agentAddRequestSchema,
  agentImportRequestSchema,
  agentRemoveRequestSchema,
  agentRenameRequestSchema,
  agentTestRequestSchema,
} from './command-request/agent.js';
import {
  metricAddRequestSchema,
  metricImportRequestSchema,
  metricRemoveRequestSchema,
  metricRenameRequestSchema,
  metricTestRequestSchema,
} from './command-request/metric.js';
import { projectInitRequestSchema, projectUnlockRequestSchema } from './command-request/project.js';
import {
  testAddRequestSchema,
  testCaseAddRequestSchema,
  testCaseImportRequestSchema,
  testCaseRemoveRequestSchema,
  testCaseRenameRequestSchema,
  testDatasetAddRequestSchema,
  testDatasetAttachRequestSchema,
  testDatasetDetachRequestSchema,
  testDatasetImportRequestSchema,
  testDatasetRemoveRequestSchema,
  testDatasetRenameRequestSchema,
  testMetricAttachRequestSchema,
  testMetricDetachRequestSchema,
  testRemoveRequestSchema,
  testEditRequestSchema,
  testRenameRequestSchema,
} from './command-request/test.js';
import { evalCancelRequestSchema } from '../eval/cancel.js';
import { evalRunRequestSchema } from '../eval/run.js';

/** Encodes every normalized project-authoring request accepted through --from-json. */
const commandRequestSchema = Schema.Union([
  projectInitRequestSchema,
  projectUnlockRequestSchema,
  agentAddRequestSchema,
  agentImportRequestSchema,
  agentRenameRequestSchema,
  agentRemoveRequestSchema,
  agentTestRequestSchema,
  testAddRequestSchema,
  testCaseAddRequestSchema,
  testCaseImportRequestSchema,
  testCaseRenameRequestSchema,
  testCaseRemoveRequestSchema,
  testDatasetAddRequestSchema,
  testDatasetImportRequestSchema,
  testDatasetAttachRequestSchema,
  testDatasetDetachRequestSchema,
  testDatasetRenameRequestSchema,
  testDatasetRemoveRequestSchema,
  testMetricAttachRequestSchema,
  testMetricDetachRequestSchema,
  testEditRequestSchema,
  testRenameRequestSchema,
  testRemoveRequestSchema,
  metricAddRequestSchema,
  metricImportRequestSchema,
  metricTestRequestSchema,
  metricRenameRequestSchema,
  metricRemoveRequestSchema,
  evalRunRequestSchema,
  evalCancelRequestSchema,
]);

type CommandRequest = typeof commandRequestSchema.Type;

export { commandRequestSchema, type CommandRequest };
