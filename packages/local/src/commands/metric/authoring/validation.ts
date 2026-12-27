import {
  isJsonArray,
  isJsonObject,
  parseWithSchema,
  type JsonValue,
  type MetricResource,
} from '@attest/contracts';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';

import { LocalError, type RequestPointer } from '../../../errors/index.js';
import { isSensitiveFieldName } from '../../../internal/redaction.js';
import {
  SECRET_REFERENCE_HINT,
  assertSafeArgv,
  assertSafeEnvironment,
} from '../../shared/process-credentials.js';

/** Rejects credential-like literals while preserving secret references for runtime resolution. */
// BOUNDARY: Authored executable and HTTP metric definitions are checked for embedded credentials before execution.
const assertSafeMetricResource = Effect.fn('assertSafeMetricResource')(function* (
  metric: MetricResource,
) {
  if (metric.definition.kind === 'exec') {
    yield* assertSafeArgv({
      argv: metric.definition.argv,
      owner: 'Metric',
      path: '/metric/definition/argv',
    });
    yield* assertSafeEnvironment(metric.definition.env, '/metric/definition/env');

    return;
  }

  if (metric.definition.kind !== 'http') return;
  const request = metric.definition.request;

  const url = yield* Effect.try({
    try: () => new URL(request.url),
    catch: (cause) =>
      new LocalError('project_invalid', 'HTTP metric URL is invalid.', {
        path: '/metric/definition/request/url',
        cause,
      }),
  });

  if (url.username.length > 0 || url.password.length > 0) {
    return yield* new LocalError(
      'project_invalid',
      'HTTP metric URLs cannot contain userinfo credentials.',
      {
        path: '/metric/definition/request/url',
        hint: 'Use a header or query environment secret reference.',
      },
    );
  }

  for (const name of url.searchParams.keys()) {
    if (isSensitiveFieldName(name)) {
      return yield* new LocalError(
        'project_invalid',
        'HTTP metric URLs cannot contain credential-like query values.',
        {
          path: '/metric/definition/request/url',
          hint: 'Use a query environment secret reference.',
        },
      );
    }
  }

  for (const [section, values] of [
    ['headers', request.headers],
    ['query', request.query],
  ] as const) {
    for (const [name, value] of Object.entries(values ?? {})) {
      const literal = parseWithSchema(Schema.String, value);

      if (isSensitiveFieldName(name) && literal.ok) {
        return yield* new LocalError(
          'project_invalid',
          'Sensitive HTTP values must use secret references.',
          {
            path: `/metric/definition/request/${section}/${name}`,
            hint: SECRET_REFERENCE_HINT,
          },
        );
      }
    }
  }

  const pending: Array<{ path: RequestPointer; value: JsonValue }> =
    request.body === undefined
      ? []
      : [{ path: '/metric/definition/request/body', value: request.body }];

  while (pending.length > 0) {
    const current = pending.shift();

    if (current === undefined) continue;

    if (isJsonArray(current.value)) {
      current.value.forEach((value, index) =>
        pending.push({ path: `${current.path}/${index}`, value }),
      );
      continue;
    }

    if (!isJsonObject(current.value)) continue;

    for (const [name, value] of Object.entries(current.value)) {
      if (isSensitiveFieldName(name) && value !== null) {
        return yield* new LocalError(
          'project_invalid',
          'HTTP metric bodies cannot contain credential-like authored values.',
          {
            path: `${current.path}/${name}`,
            hint: 'Move credentials to a header or query environment secret reference.',
          },
        );
      }

      pending.push({ path: `${current.path}/${name}`, value });
    }
  }
});

export { assertSafeMetricResource };
