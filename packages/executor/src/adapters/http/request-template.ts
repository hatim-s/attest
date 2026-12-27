import { isString, type AgentRequest, type HttpRequestTemplate } from '@attest/contracts';

import { AgentInvocationError } from '../../errors.js';
import { interpolateRequestText, mapRequestBody } from '../../internal/request-template.js';

type ResolvedHttpRequestTemplate = Omit<HttpRequestTemplate, 'headers' | 'query'> & {
  headers?: Record<string, string>;
  query?: Record<string, string>;
};

type RequestTemplateOverrides = {
  headers?: Record<string, string>;
  query?: Record<string, string>;
};

type MaterializedHttpRequest = {
  body?: string;
  headers: Record<string, string>;
  method: HttpRequestTemplate['method'];
  url: string;
};

/** Rejects case-controlled URL origins before any placeholder materialization occurs. */
const assertStaticUrlAuthority = (template: string): void => {
  const separator = template.indexOf('://');
  const authorityStart = separator + 3;
  const authorityEnd = template.slice(authorityStart).search(/[/?#]/u);

  const authority = template.slice(
    authorityStart,
    authorityEnd < 0 ? undefined : authorityStart + authorityEnd,
  );

  if (
    separator <= 0 ||
    template.slice(0, authorityStart).includes('{{') ||
    authority.includes('{{')
  ) {
    throw new AgentInvocationError(
      'invalid_envelope',
      'HTTP URL placeholders are allowed only in path or query components.',
    );
  }
};

/** Replaces authored secret references with their runtime values; a missing value is an error. */
const resolveTemplateValues = (
  authored: HttpRequestTemplate['headers'],
  overrides: Record<string, string> | undefined,
  label: string,
) => {
  const resolved: Record<string, string> = {};

  for (const [name, value] of Object.entries(authored ?? {})) {
    const override = overrides?.[name];

    if (override !== undefined) {
      resolved[name] = override;
      continue;
    }

    if (!isString(value)) {
      throw new AgentInvocationError(
        'invalid_envelope',
        `HTTP ${label} ${name} references a secret that was not resolved at runtime.`,
      );
    }

    resolved[name] = value;
  }

  return { ...resolved, ...overrides };
};

/**
 * Applies runtime-resolved headers and query values to an authored request template. Callers
 * resolve secret references outside the executor, so every reference must have an override.
 */
const resolveRequestTemplate = (
  template: HttpRequestTemplate,
  overrides: RequestTemplateOverrides,
): ResolvedHttpRequestTemplate => ({
  ...template,
  headers: resolveTemplateValues(template.headers, overrides.headers, 'header'),
  query: resolveTemplateValues(template.query, overrides.query, 'query parameter'),
});

/**
 * Approximates the bytes a request puts on the wire as its HTTP/1.1 request line, header lines,
 * and body. The cap only has to bound authored growth, so exact framing does not matter.
 */
const approximateRequestBytes = (
  method: string,
  url: URL,
  headers: Record<string, string>,
  body: string | undefined,
): number => {
  const requestLine = Buffer.byteLength(`${method} ${url.pathname}${url.search} HTTP/1.1\r\n`);

  const headerLines = Object.entries(headers).reduce(
    (total, [name, value]) => total + Buffer.byteLength(`${name}: ${value}\r\n`),
    0,
  );

  const bodyBytes = body === undefined ? 0 : Buffer.byteLength(body);

  return requestLine + headerLines + Buffer.byteLength('\r\n') + bodyBytes;
};

const materialize = (
  template: ResolvedHttpRequestTemplate,
  request: AgentRequest | undefined,
  requestCapBytes: number,
): MaterializedHttpRequest => {
  assertStaticUrlAuthority(template.url);
  const url = new URL(interpolateRequestText(template.url, request, true));

  for (const [name, value] of Object.entries(template.query ?? {})) {
    if (url.searchParams.has(name)) {
      throw new AgentInvocationError('invalid_envelope', 'HTTP query mapping is ambiguous.');
    }

    url.searchParams.set(name, interpolateRequestText(value, request, false));
  }

  const headers = Object.fromEntries(
    Object.entries(template.headers ?? {}).map(([name, value]) => [
      name,
      interpolateRequestText(value, request, false),
    ]),
  );

  const bodyValue =
    template.body === undefined ? undefined : mapRequestBody(template.body, request);

  let body: string | undefined;

  if (bodyValue !== undefined) {
    if (template.body_encoding === 'raw') {
      if (!isString(bodyValue)) {
        throw new AgentInvocationError(
          'invalid_envelope',
          'Raw HTTP request bodies must be strings.',
        );
      }

      body = bodyValue;
    } else {
      body = JSON.stringify(bodyValue);
    }
  }

  if (
    body !== undefined &&
    !Object.keys(headers).some((name) => name.toLowerCase() === 'content-type')
  ) {
    headers['content-type'] = 'application/json';
  }

  if (approximateRequestBytes(template.method, url, headers, body) > requestCapBytes) {
    throw new AgentInvocationError(
      'output_cap_exceeded',
      `Mapped HTTP request exceeds the ${requestCapBytes}-byte request cap.`,
    );
  }

  const result: MaterializedHttpRequest = { method: template.method, url: url.toString(), headers };

  if (body !== undefined) result.body = body;

  return result;
};

/** Materializes one mapped request while encoding URL substitutions and preserving JSON body types. */
const materializeHttpRequest = (
  template: ResolvedHttpRequestTemplate,
  request: AgentRequest,
  requestCapBytes: number,
): MaterializedHttpRequest => materialize(template, request, requestCapBytes);

/** Materializes a request sent outside any case, such as a background agent's shutdown call. */
const materializeStaticRequest = (
  template: ResolvedHttpRequestTemplate,
  requestCapBytes: number,
): MaterializedHttpRequest => materialize(template, undefined, requestCapBytes);

export {
  assertStaticUrlAuthority,
  materializeHttpRequest,
  materializeStaticRequest,
  resolveRequestTemplate,
  type RequestTemplateOverrides,
  type MaterializedHttpRequest,
  type ResolvedHttpRequestTemplate,
};
