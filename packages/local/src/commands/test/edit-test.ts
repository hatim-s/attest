import type { CommandRequest, ProjectResources } from '@attest/contracts';
import { contentHash } from '@attest/core';
import * as Effect from 'effect/Effect';

import { LocalError } from '../../errors/index.js';
import { findResource } from '../shared/resource-lookup.js';

type TestEditRequest = Extract<CommandRequest, { command: 'test.edit' }>;

/** Applies only requested fields and rejects metric edits that disagree with the original test. */
const editTest = Effect.fn('editTest')(function* (
  project: ProjectResources,
  request: TestEditRequest,
) {
  const original = yield* findResource('test', project.tests, request.test_id);
  let test = original;

  if (request.agent_id !== undefined) {
    yield* findResource('agent', project.agents, request.agent_id);
    test = { ...test, agent_id: request.agent_id };
  }

  if (request.name !== undefined) test = { ...test, name: request.name };

  if (request.turn_writer !== undefined) test = { ...test, turn_writer: request.turn_writer };

  if (request.defaults !== undefined && Object.keys(request.defaults).length > 0)
    test = { ...test, defaults: { ...test.defaults, ...request.defaults } };

  if (request.pass_gate !== undefined && Object.keys(request.pass_gate).length > 0)
    test = { ...test, pass_gate: { ...test.pass_gate, ...request.pass_gate } };

  const attached = new Set(original.metrics.map(({ metric_id }) => metric_id));
  const additions = new Set<string>();
  const removals = new Set<string>();

  for (const id of request.add_metrics ?? []) {
    yield* findResource('metric', project.metrics, id);

    if (attached.has(id) || additions.has(id)) {
      return yield* new LocalError(
        'project_invalid',
        `Metric ${id} is already attached to test ${test.id}.`,
        {
          path: id,
        },
      );
    }

    additions.add(id);
  }

  for (const id of request.remove_metrics ?? []) {
    yield* findResource('metric', project.metrics, id);

    if (!attached.has(id) || removals.has(id)) {
      return yield* new LocalError(
        'project_invalid',
        `Metric ${id} is not attached to test ${test.id}.`,
        {
          path: id,
        },
      );
    }

    removals.add(id);
  }

  test = {
    ...test,
    metrics: [
      ...original.metrics.filter(({ metric_id }) => !removals.has(metric_id)),
      ...[...additions].map((metric_id) => ({ metric_id })),
    ],
  };

  if (contentHash(test) === contentHash(original)) {
    return yield* new LocalError('cli_usage', `No changes to test ${test.id}.`, {
      path: test.id,
      hint: 'Pass a new value or attach or remove a metric.',
    });
  }

  return test;
});

export { editTest };
