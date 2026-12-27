import type { Mutable } from '../shared/authored-object.js';
import { parseWithSchemaSync } from '@tasdiq/contracts';
import * as Schema from 'effect/Schema';
import type {
  HttpHeaderValue,
  HttpRequestTemplate,
  JsonValue,
  SecretReference,
} from '@tasdiq/contracts';

import { isSensitiveFieldName } from '../../internal/redaction.js';
import { isLiteralTemplateValue } from '../../internal/template-value.js';
import { applyPlaceholder, mapFormBody, type CurlPlaceholderMapping } from './curl-body-mapping.js';
import {
  allowedLiterals,
  assertBodyFieldAllowed,
  assertLiteralAllowed,
  assertSafeJsonBody,
  type AllowedLiterals,
} from './curl-credentials.js';
import { CurlImportError, optionValue, tokenizeCurl } from './curl-tokenizer.js';

type CurlParserOptions = {
  /** Names the user keeps as literals although they look like credentials. */
  allowLiterals?: readonly string[];
  bearerEnv?: string;
  bodyFile?: { path: string; text: string };
  headerSecrets?: Readonly<Record<string, string>>;
  placeholders?: readonly CurlPlaceholderMapping[];
  querySecrets?: Readonly<Record<string, string>>;
};

type CurlImportPreview = {
  body: JsonValue | null;
  body_encoding: 'json' | 'raw' | null;
  headers: Record<string, string>;
  method: HttpRequestTemplate['method'];
  query: Record<string, string>;
  url: string;
};

type ParsedCurlCommand = {
  preview: CurlImportPreview;
  request: HttpRequestTemplate;
};

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;

const METHODS = new Set<string>(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

const UNSUPPORTED_VALUE_FLAGS = new Set([
  '--anyauth',
  '--aws-sigv4',
  '--cert',
  '--cert-type',
  '--config',
  '--connect-to',
  '--cookie-jar',
  '--form',
  '--form-string',
  '--ftp-account',
  '--key',
  '--key-type',
  '--netrc-file',
  '--oauth2-bearer',
  '--pass',
  '--preproxy',
  '--proxy',
  '--proxy-header',
  '--proxy-user',
  '--resolve',
  '--upload-file',
  '--user',
  '-F',
  '-T',
  '-c',
  '-u',
  '-x',
]);

const UNSUPPORTED_BOOLEAN_FLAGS = new Set([
  '--location',
  '--location-trusted',
  '--netrc',
  '--netrc-optional',
  '--path-as-is',
  '--remote-name',
  '--remote-header-name',
  '--remote-name-all',
  '--upload-flags',
  '-L',
  '-O',
]);

const IGNORED_FLAGS = new Set([
  '--compressed',
  '--no-buffer',
  '-N',
  '--fail-with-body',
  '--show-error',
  '--silent',
  '-S',
  '-s',
]);

const FILE_BODY_FLAGS = new Set(['-d', '--data', '--data-ascii', '--data-binary', '--json']);

const COOKIE_FLAGS = new Set(['-b', '--cookie']);

const normalizedSecretMap = (
  bindings: Readonly<Record<string, string>> | undefined,
): Map<string, string> =>
  new Map(
    Object.entries(bindings ?? {}).map(([name, environment]) => [name.toLowerCase(), environment]),
  );

const secretReference = (environment: string): SecretReference => ({ from_env: environment });

const parseHeader = (
  raw: string,
  headers: Record<string, HttpHeaderValue>,
  secretHeaders: Map<string, string>,
  allowed: AllowedLiterals,
  bearerEnv?: string,
): void => {
  const separator = raw.indexOf(':');
  const name = raw.slice(0, separator).trim();
  const value = raw.slice(separator + 1).trim();
  const normalized = name.toLowerCase();

  if (separator <= 0 || !HEADER_NAME.test(name) || /[\r\n]/u.test(value)) {
    throw new CurlImportError('The cURL input contains an invalid header.', ['invalid_header']);
  }

  if (Object.keys(headers).some((candidate) => candidate.toLowerCase() === normalized)) {
    throw new CurlImportError('The cURL input contains an ambiguous duplicate header.', [
      `duplicate_header:${normalized}`,
    ]);
  }

  if (normalized === 'authorization' && bearerEnv !== undefined) {
    headers[name] = { from_env: bearerEnv, scheme: 'Bearer' };

    return;
  }

  const environment = secretHeaders.get(normalized);

  if (environment === undefined) assertLiteralAllowed('header', name, value, allowed);

  headers[name] = environment === undefined ? value : secretReference(environment);
};

/** Locates the one cURL data file reference without reading or executing it. */
const findCurlBodyFilePath = (source: string): string | undefined => {
  const tokens = tokenizeCurl(source.trim());

  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;

    if (FILE_BODY_FLAGS.has(token)) {
      const value = optionValue(tokens, index, token);

      if (value.startsWith('@')) return value.slice(1);
      index += 1;
      continue;
    }

    if (
      UNSUPPORTED_VALUE_FLAGS.has(token) ||
      COOKIE_FLAGS.has(token) ||
      ['-X', '--request', '-H', '--header', '--data-raw', '--url'].includes(token)
    ) {
      index += 1;
    }
  }

  return undefined;
};

const isHttpMethod = (value: string): value is HttpRequestTemplate['method'] => METHODS.has(value);

const contentType = (headers: Readonly<Record<string, string | SecretReference>>): string => {
  const entry = Object.entries(headers).find(([name]) => name.toLowerCase() === 'content-type');

  return isLiteralTemplateValue(entry?.[1]) ? entry[1].toLowerCase() : '';
};

/** Parses one cURL command into a strict, secret-reference-only HTTP request template. */
const parseCurlCommand = (source: string, options: CurlParserOptions = {}): ParsedCurlCommand => {
  const tokens = tokenizeCurl(source.trim());

  if (tokens[0] !== 'curl') {
    throw new CurlImportError('The import must contain exactly one cURL command.', [
      'missing_curl',
    ]);
  }

  const unsupported: string[] = [];
  const headers: Record<string, HttpHeaderValue> = {};
  const secretHeaders = normalizedSecretMap(options.headerSecrets);
  const allowed = allowedLiterals(options.allowLiterals);

  if (options.bearerEnv !== undefined && secretHeaders.has('authorization'))
    throw new CurlImportError('--bearer-env conflicts with --header-env Authorization.', [
      'duplicate_authorization_binding',
    ]);

  let method: HttpRequestTemplate['method'] | undefined;
  let rawBody: string | undefined;
  let bodyFlag: string | undefined;
  let bodyFilePath: string | undefined;
  let rawUrl: string | undefined;

  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;

    if (IGNORED_FLAGS.has(token)) continue;

    if (UNSUPPORTED_VALUE_FLAGS.has(token)) {
      unsupported.push(token);
      index += 1;
      continue;
    }

    if (UNSUPPORTED_BOOLEAN_FLAGS.has(token)) {
      unsupported.push(token);
      continue;
    }

    if (['-X', '--request'].includes(token)) {
      const value = optionValue(tokens, index, token).toUpperCase();
      index += 1;

      if (!isHttpMethod(value)) unsupported.push(token);
      else if (method !== undefined && method !== value) unsupported.push('ambiguous_method');
      else method = value;
      continue;
    }

    if (['-H', '--header'].includes(token)) {
      parseHeader(
        optionValue(tokens, index, token),
        headers,
        secretHeaders,
        allowed,
        options.bearerEnv,
      );
      index += 1;
      continue;
    }

    if (COOKIE_FLAGS.has(token)) {
      optionValue(tokens, index, token);
      index += 1;

      const binding = secretHeaders.get('cookie');

      if (binding === undefined)
        throw new CurlImportError(
          `cURL option ${token} requires a Cookie environment binding.`,
          ['unsafe_header:cookie'],
          {
            hint: 'Pass --header-env Cookie=VARIABLE_NAME.',
            credential: { kind: 'header', name: 'Cookie', literalAllowed: false },
          },
        );

      parseHeader('Cookie: placeholder', headers, secretHeaders, allowed);
      continue;
    }

    if (FILE_BODY_FLAGS.has(token) || token === '--data-raw') {
      const value = optionValue(tokens, index, token);
      index += 1;

      if (bodyFlag !== undefined) {
        unsupported.push('ambiguous_body');
        continue;
      }

      bodyFlag = token;

      if (token !== '--data-raw' && value.startsWith('@')) bodyFilePath = value.slice(1);
      else rawBody = value;
      continue;
    }

    if (token === '--url') {
      const value = optionValue(tokens, index, token);
      index += 1;

      if (rawUrl !== undefined) unsupported.push('ambiguous_url');
      else rawUrl = value;
      continue;
    }

    if (token.startsWith('-')) {
      unsupported.push(token.match(/^--[\w-]+|^-[A-Za-z]/u)?.[0] ?? 'unknown_option');
      continue;
    }

    if (rawUrl !== undefined) unsupported.push('ambiguous_url');
    else rawUrl = token;
  }

  if (unsupported.length > 0) {
    const flags = [...new Set(unsupported)];

    throw new CurlImportError(
      `The cURL input uses unsupported or ambiguous options: ${flags.join(', ')}.`,
      flags,
    );
  }

  if (rawUrl === undefined)
    throw new CurlImportError('The cURL input has no URL.', ['missing_url']);

  if (bodyFilePath !== undefined) {
    if (options.bodyFile?.path !== bodyFilePath) {
      throw new CurlImportError('The cURL body file must be resolved by the importer.', [
        `file_body:${bodyFilePath}`,
      ]);
    }

    rawBody = options.bodyFile.text;
  }

  if (!URL.canParse(rawUrl)) {
    throw new CurlImportError('The cURL URL is invalid.', ['invalid_url']);
  }

  const url = new URL(rawUrl);

  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new CurlImportError('The cURL URL contains an unsafe component.', ['unsafe_url']);
  }

  const query: Record<string, string | SecretReference> = {};
  const secretQuery = normalizedSecretMap(options.querySecrets);

  for (const [name, value] of url.searchParams) {
    if (Object.hasOwn(query, name)) {
      throw new CurlImportError('The cURL URL contains an ambiguous duplicate query value.', [
        `duplicate_query:${name}`,
      ]);
    }

    const environment = secretQuery.get(name.toLowerCase());

    if (environment === undefined) assertLiteralAllowed('query', name, value, allowed);

    query[name] = environment === undefined ? value : secretReference(environment);
  }

  url.search = '';

  const hasHeader = (name: string): boolean =>
    Object.keys(headers).some((header) => header.toLowerCase() === name);

  // A saved request often has its credentials removed, so a binding also adds what is missing.
  for (const name of Object.keys(options.headerSecrets ?? {})) {
    if (!hasHeader(name.toLowerCase()))
      parseHeader(`${name}: placeholder`, headers, secretHeaders, allowed);
  }

  const queryNames = new Set(Object.keys(query).map((name) => name.toLowerCase()));

  for (const [name, environment] of Object.entries(options.querySecrets ?? {})) {
    if (!queryNames.has(name.toLowerCase())) query[name] = secretReference(environment);
  }

  if (options.bearerEnv !== undefined && !hasHeader('authorization'))
    headers.Authorization = { from_env: options.bearerEnv, scheme: 'Bearer' };

  if (bodyFlag === '--json') {
    if (!hasHeader('content-type')) headers['Content-Type'] = 'application/json';

    if (!hasHeader('accept')) headers.Accept = 'application/json';
  }

  let body: JsonValue | undefined;
  let bodyEncoding: 'json' | 'raw' | undefined;

  if (rawBody !== undefined) {
    const mediaType = contentType(headers);
    const formEncoded = mediaType.startsWith('application/x-www-form-urlencoded');
    let parsedJson: JsonValue | undefined;

    if (!formEncoded) {
      try {
        parsedJson = parseWithSchemaSync(Schema.Json, JSON.parse(rawBody.replace(/^\uFEFF/u, '')));
      } catch {
        parsedJson = undefined;
      }
    }

    if (bodyFlag === '--json' && parsedJson === undefined)
      throw new CurlImportError('cURL --json requires a valid JSON body.', ['invalid_json_body']);

    if (
      parsedJson !== undefined &&
      (mediaType.length === 0 || /(?:\/|\+)json(?:;|$)/u.test(mediaType))
    ) {
      body = parsedJson;

      for (const mapping of options.placeholders ?? []) body = applyPlaceholder(body, mapping);
      assertSafeJsonBody(body, allowed);

      if (bodyFlag === '--data-binary' && (options.placeholders?.length ?? 0) === 0) {
        body = rawBody;
        bodyEncoding = 'raw';
      } else {
        bodyEncoding = 'json';
      }
    } else if (formEncoded) {
      body = mapFormBody(rawBody, options.placeholders ?? [], allowed);
      bodyEncoding = 'raw';
    } else {
      if ((options.placeholders?.length ?? 0) > 0) {
        throw new CurlImportError(
          '--map-body needs a JSON or form body, and this one is plain text.',
          ['raw_body_mapping'],
          { hint: 'Write {{input}} in the body of the cURL file where the case input belongs.' },
        );
      }

      if (isSensitiveFieldName(rawBody)) {
        throw new CurlImportError(
          'The raw cURL body may contain an unsafe credential.',
          ['unsafe_raw_body'],
          {
            hint: 'If it holds a credential, delete it from the body and send it with --header-env NAME=VARIABLE. If the word is ordinary text, send the text as a value in a JSON body.',
          },
        );
      }

      // cURL sends `-d 'key=value'` as a form even when the command names no content type.
      if (mediaType.length === 0) {
        for (const [name, value] of new URLSearchParams(rawBody))
          assertBodyFieldAllowed({ name, value, encoding: 'form' }, allowed);
      }

      body = rawBody;
      bodyEncoding = 'raw';
    }
  } else if ((options.placeholders?.length ?? 0) > 0) {
    throw new CurlImportError(
      '--map-body needs a request body, and the cURL file has none.',
      ['missing_body'],
      { hint: 'Add the body to the cURL file with --json, or write {{input}} in its URL.' },
    );
  }

  const resolvedMethod = method ?? (body === undefined ? 'GET' : 'POST');

  const request: Mutable<HttpRequestTemplate> = {
    // `URL` escapes the braces of a placeholder such as `/orders/{{input/id}}`, so that path stays raw.
    url: rawUrl.includes('{{') ? rawUrl.replace(/\?.*$/su, '') : url.href,
    method: resolvedMethod,
  };

  if (Object.keys(headers).length > 0) request.headers = headers;

  if (Object.keys(query).length > 0) request.query = query;

  if (body !== undefined) request.body = body;

  if (bodyEncoding !== undefined) request.body_encoding = bodyEncoding;

  const redactTemplateValue = (value: string | SecretReference): string => {
    if (isLiteralTemplateValue(value)) return value;

    if ('from_env' in value) return `[from_env:${value.from_env}]`;

    return '[from_file]';
  };

  return {
    request,
    preview: {
      url: request.url,
      method: request.method,
      headers: Object.fromEntries(
        Object.entries(headers).map(([name, value]) => [name, redactTemplateValue(value)]),
      ),
      query: Object.fromEntries(
        Object.entries(query).map(([name, value]) => [name, redactTemplateValue(value)]),
      ),
      body: body ?? null,
      body_encoding: bodyEncoding ?? null,
    },
  };
};

export { findCurlBodyFilePath, parseCurlCommand, type CurlImportPreview };
