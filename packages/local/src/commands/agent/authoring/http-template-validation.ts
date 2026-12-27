import { isJsonArray, isString, hasUnknownRequestPlaceholder } from '@attest/contracts';
import type { AgentResource, JsonValue, SecretReference } from '@attest/contracts';
import * as Effect from 'effect/Effect';

import { LocalError, type RequestPointer } from '../../../errors/index.js';
import { isImportCredentialName, isSensitiveFieldName } from '../../../internal/redaction.js';
import { isLiteralTemplateValue } from '../../../internal/template-value.js';
import { SECRET_REFERENCE_HINT } from '../../shared/process-credentials.js';

const isJsonObject = (value: JsonValue): value is { [key: string]: JsonValue } =>
  value !== null && typeof value === 'object' && !isJsonArray(value);

const findSensitiveBodyField = (value: JsonValue, path = ''): string | undefined => {
  if (isJsonArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const found = findSensitiveBodyField(value[index]!, `${path}/${String(index)}`);

      if (found !== undefined) return found;
    }

    return undefined;
  }

  if (!isJsonObject(value)) return undefined;

  for (const [name, entry] of Object.entries(value)) {
    if (isSensitiveFieldName(name)) return `${path}/${name}`;
    const found = findSensitiveBodyField(entry, `${path}/${name}`);

    if (found !== undefined) return found;
  }

  return undefined;
};

/** Names the first credential-like entry authored as a literal instead of a secret reference. */
const findLiteralSensitiveEntry = (
  entries: Readonly<Record<string, string | SecretReference>> | undefined,
): string | undefined => {
  for (const [name, value] of Object.entries(entries ?? {})) {
    if (isSensitiveFieldName(name) && isLiteralTemplateValue(value)) return name;
  }

  return undefined;
};

/** Checks request values, including nested JSON bodies, for unsupported slots. */
const hasUnknownTemplateSlot = (value: JsonValue): boolean => {
  if (isString(value)) return hasUnknownRequestPlaceholder(value);

  if (isJsonArray(value)) return value.some(hasUnknownTemplateSlot);

  return isJsonObject(value) && Object.values(value).some(hasUnknownTemplateSlot);
};

type UrlProblem = { message: string; hint: string };

const SEND_IN_HEADER =
  'Delete it from the URL and pass it with `--header-env HEADER=VARIABLE_NAME`, such as `--header-env Authorization=API_KEY`.';

/**
 * Says which part of a URL an agent definition may not hold, and where that part goes instead. The
 * URL can hold a secret, so neither text repeats any of it.
 */
const findUrlProblem = (url: URL): UrlProblem | undefined => {
  if (!['http:', 'https:'].includes(url.protocol))
    return {
      message: 'The URL has to start with http:// or https://.',
      hint: 'Pass the full address, such as http://localhost:3000/chat.',
    };

  if (url.username.length > 0 || url.password.length > 0)
    return { message: 'The URL holds a user name or a password.', hint: SEND_IN_HEADER };

  if ([...url.searchParams.keys()].some(isImportCredentialName))
    return {
      message: 'The URL holds a credential after the `?`.',
      hint: `${SEND_IN_HEADER} If the API reads it only from the URL, use \`attest agent import\` with \`--query-env\`.`,
    };

  if (url.search.length > 0)
    return {
      message: 'The URL has query values after the `?`.',
      hint: 'Delete them from the URL. A callback agent takes them with `--query NAME=VALUE`. For another API, save the request as a cURL file and use `attest agent import`.',
    };

  if (url.hash.length > 0)
    return {
      message: 'The URL has a part after the `#`, which is never sent.',
      hint: 'Delete that part.',
    };
};

const unsupportedPlaceholder = (path: RequestPointer) =>
  new LocalError('project_invalid', 'HTTP request contains an unsupported placeholder.', { path });

/** Hides the one placeholder that only this request may use, such as `{{job_id}}`. */
const omitReference = (text: string, referenceSlot: string | undefined): string =>
  referenceSlot === undefined ? text : text.replaceAll(referenceSlot, 'reference');

/** Rejects an unsafe authored URL and returns it with placeholders filled. */
// BOUNDARY: Authored URLs are checked for credentials and unsupported forms before requests are allowed.
const assertSafeHttpUrl = Effect.fn('assertSafeHttpUrl')(function* (
  template: string,
  path: RequestPointer,
  referenceSlot?: string,
) {
  if (hasUnknownRequestPlaceholder(omitReference(template, referenceSlot)))
    return yield* unsupportedPlaceholder(path);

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
    return yield* new LocalError(
      'project_invalid',
      'Mapped HTTP URL placeholders are allowed only in path or query components.',
      { path },
    );
  }

  const url = yield* Effect.try({
    try: () => new URL(template.replaceAll(/\{\{[^}]+\}\}/gu, 'placeholder')),
    catch: () => new LocalError('project_invalid', 'Mapped HTTP URL is invalid.', { path }),
  });

  const problem = findUrlProblem(url);

  if (problem !== undefined)
    return yield* new LocalError('project_invalid', problem.message, { path, hint: problem.hint });

  return url;
});

/** Rejects an unsafe authored HTTP template and returns its URL with placeholders filled. */
// BOUNDARY: Authored HTTP templates are checked for credential literals and sensitive body fields before requests are allowed.
const assertSafeHttpTemplate = Effect.fn('assertSafeHttpTemplate')(function* (
  request: Extract<AgentResource['transport'], { kind: 'http' }>['request'],
  path: RequestPointer,
  referenceSlot?: string,
) {
  const url = yield* assertSafeHttpUrl(request.url, `${path}/url`, referenceSlot);

  const literalMappings = [request.headers, request.query].flatMap((entries) =>
    Object.values(entries ?? {})
      .filter(isString)
      .map((text) => omitReference(text, referenceSlot)),
  );

  if (hasUnknownTemplateSlot([...literalMappings, request.body ?? null]))
    return yield* unsupportedPlaceholder(path);

  const literalHeader = findLiteralSensitiveEntry(request.headers);

  if (literalHeader !== undefined) {
    return yield* new LocalError('project_invalid', 'Sensitive HTTP headers must use references.', {
      path: `${path}/headers/${literalHeader}`,
      hint: SECRET_REFERENCE_HINT,
    });
  }

  const literalQuery = findLiteralSensitiveEntry(request.query);

  if (literalQuery !== undefined) {
    return yield* new LocalError(
      'project_invalid',
      'Sensitive HTTP query values must use references.',
      { path: `${path}/query/${literalQuery}`, hint: SECRET_REFERENCE_HINT },
    );
  }

  const sensitiveBody =
    request.body === undefined ? undefined : findSensitiveBodyField(request.body);

  if (sensitiveBody !== undefined) {
    return yield* new LocalError(
      'project_invalid',
      'Mapped HTTP bodies cannot contain credentials.',
      {
        path: `${path}/body${sensitiveBody}`,
        hint: 'Move credentials to an environment-backed header or query reference.',
      },
    );
  }

  return url;
});

export {
  assertSafeHttpTemplate,
  assertSafeHttpUrl,
  findLiteralSensitiveEntry,
  findSensitiveBodyField,
};
