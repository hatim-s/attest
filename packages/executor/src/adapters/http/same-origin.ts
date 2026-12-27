import * as Effect from 'effect/Effect';
import { tryOwned, type RawExcerpt } from '@tasdiq/contracts';
import { AgentInvocationError } from '../../errors.js';
import type { MaterializedHttpRequest } from './request-template.js';

/** Requires a redirect or polling URL to retain the exact configured origin. */
const requireSameOrigin = (candidate: URL, origin: URL): void => {
  if (candidate.origin !== origin.origin) {
    throw new AgentInvocationError(
      'http_status',
      'Mapped HTTP redirect or polling URL changed origin.',
    );
  }
};

type RedirectResponse = {
  status: number;
  headers: Record<string, string>;
  rawExcerpt: RawExcerpt;
  url: URL;
};

/** Follows at most three same-origin redirects that preserve the request method and body. */
const followHttpRedirects = <A extends RedirectResponse>(
  request: MaterializedHttpRequest,
  send: (request: MaterializedHttpRequest) => Effect.Effect<A, AgentInvocationError>,
) =>
  Effect.gen(function* () {
    const origin = new URL(request.url);
    let current = request;

    for (let redirects = 0; ; redirects += 1) {
      // A redirect response proves the original exchange reached an application.
      const response = yield* Effect.mapError(send(current), (error) =>
        redirects === 0 ? error : error.copyWith({ applicationStarted: true }),
      );

      if (response.status !== 307 && response.status !== 308) return response;
      const location = response.headers.location;

      if (location === undefined || redirects === 3)
        return yield* Effect.fail(
          new AgentInvocationError(
            'http_status',
            `Mapped HTTP returned status ${response.status}.`,
            {
              httpStatus: response.status,
              rawExcerpt: response.rawExcerpt,
            },
          ),
        );

      const redirected = new URL(location, response.url);
      yield* tryOwned(AgentInvocationError, () => requireSameOrigin(redirected, origin));
      current = { ...current, url: redirected.toString() };
    }
  });

export { followHttpRedirects, requireSameOrigin };
