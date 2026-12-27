import type { CommandRequest, ProjectResources } from '@attest/contracts';
import * as Effect from 'effect/Effect';

import { LocalError } from '../../errors/index.js';
import { findResource } from '../shared/resource-lookup.js';

type TestEditRequest = Extract<CommandRequest, { command: 'test.edit' }>;

/** Leaves existing settings intact when callers supply undefined optional fields. */
const definedSettings = <Settings extends object>(settings: Settings): Partial<Settings> => {
  const defined = { ...settings };

  for (const key in defined) {
    if (defined[key] === undefined) delete defined[key];
  }

  return defined;
};

/** Applies only requested fields and rejects metric edits that disagree with the original test. */
const editTest = Effect.fn('editTest')(function* (
  project: ProjectResources,
  request: TestEditRequest,
) {
  if (
    request.agent_id === undefined &&
    request.name === undefined &&
    request.turn_writer === undefined &&
    !request.add_metrics?.length &&
    !request.remove_metrics?.length &&
    !Object.keys(request.defaults ?? {}).length &&
    request.pass_gate === undefined
  ) {
    return yield* new LocalError('cli_usage', `No changes to test ${request.test_id}.`, {
      hint: `Pass --agent, --name, --add-metric, --remove-metric, a pass gate flag, --turn-writer-agent, or --turn-writer-model. Run \`attest show test ${request.test_id}\` to see its settings.`,
    });
  }

  const original = yield* findResource('test', project.tests, request.test_id);
  let test = original;

  if (request.agent_id !== undefined) {
    yield* findResource('agent', project.agents, request.agent_id);
    test = { ...test, agent_id: request.agent_id };
  }

  if (request.name !== undefined) test = { ...test, name: request.name };

  if (request.turn_writer !== undefined) test = { ...test, turn_writer: request.turn_writer };

  if (request.defaults !== undefined && Object.keys(request.defaults).length > 0)
    test = { ...test, defaults: { ...test.defaults, ...definedSettings(request.defaults) } };

  if (request.pass_gate === null) {
    test = { ...test, pass_gate: undefined };
  } else if (request.pass_gate !== undefined && Object.keys(request.pass_gate).length > 0) {
    test = { ...test, pass_gate: { ...test.pass_gate, ...definedSettings(request.pass_gate) } };
  }

  const attached = new Set(original.metrics.map(({ metric_id }) => metric_id));
  const additions = new Set<string>();
  const removals = new Set<string>();

  for (const [index, id] of (request.add_metrics ?? []).entries()) {
    const path = `/add_metrics/${index}` as const;
    yield* findResource('metric', project.metrics, id, path);

    if (attached.has(id) || additions.has(id)) {
      return yield* new LocalError(
        'project_invalid',
        `Metric ${id} is already attached to test ${test.id}.`,
        {
          path,
          hint: `Review the attachments with \`attest show test ${test.id}\`. Use --add-metric for a new attachment and --remove-metric for an existing one.`,
        },
      );
    }

    additions.add(id);
  }

  for (const [index, id] of (request.remove_metrics ?? []).entries()) {
    const path = `/remove_metrics/${index}` as const;
    yield* findResource('metric', project.metrics, id, path);

    if (!attached.has(id) || removals.has(id)) {
      return yield* new LocalError(
        'project_invalid',
        `Metric ${id} is not attached to test ${test.id}.`,
        {
          path,
          hint: `Review the attachments with \`attest show test ${test.id}\`. Use --add-metric for a new attachment and --remove-metric for an existing one.`,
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

  return test;
});

export { editTest };
