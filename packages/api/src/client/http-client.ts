import * as Effect from 'effect/Effect';
import { parseWithSchema } from '@attest/contracts';
import type { PageQuery, RunStartRequest } from '@attest/core/records';
import type { ApiCapabilities } from '../contract/bootstrap.js';
import { apiErrorEnvelopeSchema } from '../contract/errors.js';
import { apiResponses } from '../contract/responses.js';
import { apiRoutes, buildPath, type ApiRoute, type PathParams } from '../contract/routes.js';
import type { ApiClient, RequestOptions } from './api-client.js';
import { ApiError, type ApiRequestError } from './api-error.js';
import { observeRequest } from './request-observation.js';

type RequestPayload =
  { query: URLSearchParams; body?: never } | { body: RunStartRequest; query?: never };

/** Serialises a flat query; absent fields are omitted so the server applies its defaults. */
const toSearch = (query: Readonly<Record<string, string | number | undefined>>): URLSearchParams =>
  new URLSearchParams(
    Object.entries(query).flatMap(([name, value]) =>
      value === undefined ? [] : [[name, String(value)]],
    ),
  );

/** Picks the page fields; decoded queries also carry an open index signature. */
const pageSearch = ({ cursor, limit }: PageQuery) => toSearch({ cursor, limit });

/** Keep the existing request initializers for custom fetch implementations. */
const toRequestInit = (method: 'GET' | 'POST', body?: RunStartRequest): RequestInit => {
  if (method === 'GET') return { headers: { Accept: 'application/json' } };

  if (body === undefined) return { method, headers: { Accept: 'application/json' } };

  return {
    method,
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
};

/** Parses every received body at the transport edge before exposing domain records. */
const createHttpClient = (
  baseUrl: string,
  capabilities: ApiCapabilities,
  fetchFn: typeof fetch,
): ApiClient => {
  /** The route key selects the method, path pattern and response schema together. */
  const request = <Route extends ApiRoute>(
    route: Route,
    params: PathParams<(typeof apiRoutes)[Route]['path']> & Record<string, string>,
    options?: RequestOptions,
    payload?: RequestPayload,
  ): Effect.Effect<(typeof apiResponses)[Route]['Type'], ApiError | ApiRequestError> => {
    const { method, path: pattern } = apiRoutes[route];
    const path = buildPath(pattern, params);
    const schema = apiResponses[route];

    return Effect.gen(function* () {
      const { query, body: requestBody } = payload ?? {};
      const search = query === undefined || query.size === 0 ? '' : `?${query.toString()}`;

      const controller = new AbortController();

      const signal =
        options?.signal === undefined
          ? controller.signal
          : AbortSignal.any([controller.signal, options.signal]);

      const response = yield* observeRequest(
        () =>
          fetchFn(`${baseUrl}${path}${search}`, { ...toRequestInit(method, requestBody), signal }),
        () => controller.abort(),
        (late) => late.body?.cancel() ?? Promise.resolve(),
      );

      const text = yield* observeRequest(
        () => response.text(),
        () => controller.abort(),
      );

      const body: unknown = yield* Effect.try(() => {
        const parsed: unknown = JSON.parse(text);

        return parsed;
      }).pipe(Effect.orElseSucceed(() => undefined));

      if (!response.ok) {
        const envelope = parseWithSchema(apiErrorEnvelopeSchema, body);

        return yield* Effect.fail(
          envelope.ok
            ? new ApiError(
                response.status,
                envelope.value.error.code,
                envelope.value.error.message,
                {
                  details: envelope.value.error.details,
                },
              )
            : new ApiError(
                response.status,
                'INVALID_RESPONSE',
                `Attest API request failed (${response.status}).`,
              ),
        );
      }

      const parsed = parseWithSchema(schema, body);

      if (!parsed.ok)
        return yield* Effect.fail(
          new ApiError(
            response.status,
            'INVALID_RESPONSE',
            parsed.error.issues
              .map(({ path, message }) => `${path.map(String).join('.')}: ${message}`)
              .join('; '),
          ),
        );

      return parsed.value;
    });
  };

  return {
    mode: { kind: 'live' },
    capabilities,
    listOverviews: (options) => request('listOverviews', {}, options),
    listProjects: (options) => request('listProjects', {}, options),
    getProjectOverview: (params, options) => request('getProjectOverview', params, options),
    listEvals: (params, query, options) =>
      request('listEvals', params, options, { query: pageSearch(query) }),
    listEvalRuns: (params, { cursor, limit, since, until }, options) =>
      request('listEvalRuns', params, options, {
        query: toSearch({ cursor, limit, since, until }),
      }),
    getEvalCaseWindow: (params, query, options) =>
      request('getEvalCaseWindow', params, options, { query: pageSearch(query) }),
    getCaseHistory: (params, query, options) =>
      request('getCaseHistory', params, options, { query: pageSearch(query) }),
    getActivity: (params, { from, to }, options) =>
      request('getActivity', params, options, { query: toSearch({ from, to }) }),
    listRuns: (params, query, options) =>
      request('listRuns', params, options, { query: pageSearch(query) }),
    getRun: (params, options) => request('getRun', params, options),
    listCaseSummaries: (params, { cursor, limit, suiteName }, options) =>
      request('listCaseSummaries', params, options, {
        query: toSearch({ cursor, limit, suiteName }),
      }),
    getCase: (params, options) => request('getCase', params, options),
    listRunSuites: (params, options) => request('listRunSuites', params, options),
    getDiff: (params, options) => request('getDiff', params, options),
    listTests: (params, options) => request('listTests', params, options),
    startRun: (params, body, options) => request('startRun', params, options, { body }),
    cancelRun: (params, options) => request('cancelRun', params, options),
  };
};

export { createHttpClient };
