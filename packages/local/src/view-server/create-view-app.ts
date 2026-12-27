import { createApiApp, createDashboardHtml } from '@attest/api';
import { API_ERROR_STATUS, type ApiErrorEnvelope } from '@attest/api/contract';
import { Hono, type HonoRequest } from 'hono';

import type { CreateViewAppOptions } from './types.js';

const forbidden: ApiErrorEnvelope = {
  error: { code: 'FORBIDDEN', message: 'Request origin is not allowed.' },
};

const SAFE_METHODS = new Set(['GET', 'HEAD']);

/** Takes the path routing matches, which is decoded: `/%61pi/projects` reaches the API too. */
const isApiPath = (path: string) => path === '/api' || path.startsWith('/api/');

/** The router leaves a malformed escape as it is, so such a path could be read in two ways. */
const isDecodable = (pathname: string): boolean => {
  try {
    decodeURIComponent(pathname);

    return true;
  } catch {
    return false;
  }
};

/** What a browser's `Sec-Fetch-Site` may say for a request the dashboard sent or a user typed. */
const OWN_FETCH_SITES = new Set(['same-origin', 'none']);

/**
 * Allows a request only from the dashboard itself. A browser names the page that sent a POST in
 * `Origin`, including a cross-site form, so a request that can start or cancel a run must carry
 * the server's own origin; any request naming another origin is refused. Browsers also send
 * `Sec-Fetch-Site` on every request, `no-cors` ones such as an `<img>` included, so a GET another
 * site triggers is refused too. Clients that send neither header, such as curl, can still read.
 */
const isAllowedRequest = (
  { raw: request, path }: Pick<HonoRequest, 'raw' | 'path'>,
  allowedOrigin: string | undefined,
): boolean => {
  // Loopback binding alone does not stop a browser using a rebound external hostname.
  const { origin: requestOrigin, pathname } = new URL(request.url);

  const namedDashboard =
    allowedOrigin === 'http://127.0.0.1:4412' && requestOrigin === 'http://attest.localhost';

  if (requestOrigin !== allowedOrigin && !namedDashboard) return false;

  if (!isDecodable(pathname)) return false;

  const site = request.headers.get('Sec-Fetch-Site');

  if (site !== null && !OWN_FETCH_SITES.has(site)) {
    // A link can open a dashboard page. The API still requires the dashboard origin.
    return (
      request.method === 'GET' &&
      !isApiPath(path) &&
      !request.headers.has('Origin') &&
      request.headers.get('Sec-Fetch-Mode') === 'navigate' &&
      request.headers.get('Sec-Fetch-Dest') === 'document'
    );
  }

  const origin = request.headers.get('Origin');

  if (origin === null) return SAFE_METHODS.has(request.method);

  return origin === requestOrigin;
};

/** Composes the loopback dashboard host with host-owned origin policy. */
const createViewApp = (options: CreateViewAppOptions): Hono => {
  const dashboardHtml = createDashboardHtml(options.indexHtml, {
    kind: 'http',
    host: 'local',
    baseUrl: '/api',
    capabilities: { control: options.control !== undefined },
  });

  const app = new Hono();

  app.use('*', async (context, next) => {
    context.header('Cache-Control', 'no-store');
    context.header('X-Content-Type-Options', 'nosniff');
    context.header('Referrer-Policy', 'no-referrer');
    context.header('Cross-Origin-Opener-Policy', 'same-origin');
    context.header('X-Frame-Options', 'DENY');

    if (!isAllowedRequest(context.req, options.allowedOrigin())) {
      return context.json(forbidden, API_ERROR_STATUS.FORBIDDEN);
    }

    await next();
  });

  app.get('/', (context) => context.html(dashboardHtml));
  app.route('/api', createApiApp({ catalog: options.catalog, control: options.control }));

  // The dashboard keeps its page after `#`, which a typed or shortened address often lacks. Only a
  // page load is sent on, so a missing icon or script still gets a 404.
  app.get('*', (context) => {
    const { pathname, search } = new URL(context.req.url);

    return !isApiPath(context.req.path) &&
      (context.req.header('Accept') ?? '').includes('text/html')
      ? context.redirect(`/#${pathname}${search}`)
      : context.notFound();
  });

  return app;
};

export { createViewApp };
