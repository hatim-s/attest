import {
  METRIC_PRESETS,
  METRIC_RESOURCE_SCHEMA_ID,
  type ProjectResources,
  type TestCheck,
  type TestResource,
} from '@attest/contracts';
import * as Effect from 'effect/Effect';
import { isDeepStrictEqual } from 'node:util';

import { LocalError } from '../../errors/index.js';

type AttachCheckResult = {
  metrics: ProjectResources['metrics'];
  test: TestResource;
};

/**
 * Attaches the metric behind `--check`, whose id is the preset id, and adds it when the project
 * has none. An existing metric with that id is shared only when it does the same comparison.
 */
const attachCheck = Effect.fn('attachCheck')(function* (
  metrics: ProjectResources['metrics'],
  test: TestResource,
  check: TestCheck,
): Effect.fn.Return<AttachCheckResult, LocalError> {
  const preset = METRIC_PRESETS.find(({ id }) => id === check);

  if (preset === undefined) {
    return yield* new LocalError('internal_error', `The check ${check} has no metric preset.`);
  }

  const { definition, name } = preset;
  const existing = metrics.find(({ id }) => id === check);

  if (existing !== undefined && !isDeepStrictEqual(existing.definition, definition)) {
    return yield* new LocalError(
      'project_invalid',
      `The project has a metric ${check} that does something else.`,
      {
        path: '--check',
        hint: `Pass --metric ${check} to attach that metric as it is, or rename it with \`attest metric rename\`.`,
      },
    );
  }

  const attached = test.metrics.some(({ metric_id }) => metric_id === check);

  return {
    metrics:
      existing === undefined
        ? [...metrics, { schema: METRIC_RESOURCE_SCHEMA_ID, id: check, name, definition }]
        : metrics,
    test: attached ? test : { ...test, metrics: [...test.metrics, { metric_id: check }] },
  };
});

export { attachCheck };
