import { parseJsonPointer, tryOwned, type StreamFormat } from '@tasdiq/contracts';
import * as Effect from 'effect/Effect';

import { LocalError, type CallerPath } from '../../errors/index.js';
import { validateCommandRequest } from '../shared/command-request.js';
import { parseSecretBindings } from '../shared/secret-bindings.js';
import { parseDuration } from '../shared/authoring-parsing.js';
import { parseJsonValues } from './authoring/input-parsers.js';
import { DEFAULT_RESPONSE_POINTER } from './curl-import-command.js';
import { parseCurlCommand } from './curl-parser.js';
import { CurlImportError } from './curl-tokenizer.js';
import type { AgentRequest } from './types.js';

type CurlImportRequest = Extract<AgentRequest<'agent.import'>, { source_type: 'curl' }>;

type PollingImport = Extract<CurlImportRequest, { polling: object }>;

type DirectImport = Extract<CurlImportRequest, { extraction: object }>;

type CurlImportCandidate = Omit<
  Extract<CurlImportRequest, { stream_format: StreamFormat }>,
  'stream_format'
> & {
  extraction?: DirectImport['extraction'];
  polling?: Partial<PollingImport['polling']>;
  stream_format?: StreamFormat;
};

/** cURL import flags, before they become one validated agent.import request. */
type CurlImportFields = {
  agentId: string;
  allowLiteral?: readonly string[];
  attemptTimeout?: string;
  bearerEnv?: string;
  bodyTimeout?: string;
  connectTimeout?: string;
  dryRun?: boolean;
  errorPointer?: string;
  expectedProjectHash?: string;
  firstByteTimeout?: string;
  headerEnv?: readonly string[];
  idempotencyHeader?: string;
  mapBody?: readonly string[];
  name?: string;
  pollFailure?: readonly string[];
  pollJobIdPointer?: string;
  pollMaximumInterval?: string;
  pollMinimumInterval?: string;
  pollStatusPointer?: string;
  pollStatusUrlPointer?: string;
  pollStatusUrlTemplate?: string;
  pollSuccess?: readonly string[];
  queryEnv?: readonly string[];
  remoteJobIdPointer?: string;
  replace?: boolean;
  requestCapBytes?: string;
  responseCapBytes?: string;
  responsePointer?: string;
  retries?: string;
  retryDelay?: string;
  streamFormat?: StreamFormat;
  source: string;
  tracePointer?: string;
  yes?: boolean;
};

const mapBodyHint = (target: string): string =>
  `Write \`${target}=\` to send the whole input, or \`${target}=/name\` to send one field of it.`;

/** The flags that fill what every polling mapping needs. */
const POLLING_FLAGS = [
  ['pollJobIdPointer', '--poll-job-id-pointer'],
  ['pollStatusPointer', '--poll-status-pointer'],
  ['pollSuccess', '--poll-success'],
  ['pollFailure', '--poll-failure'],
  ['pollMinimumInterval', '--poll-minimum-interval'],
  ['pollMaximumInterval', '--poll-maximum-interval'],
] as const satisfies readonly (readonly [keyof CurlImportFields, CallerPath])[];

/** Names every polling flag that is still missing, which the request schema cannot do. */
const assertPollingComplete = Effect.fn('assertPollingComplete')(function* (
  options: CurlImportFields,
) {
  const missing: CallerPath[] = POLLING_FLAGS.flatMap(([field, flag]) =>
    options[field] === undefined ? [flag] : [],
  );

  if (options.pollStatusUrlPointer === undefined && options.pollStatusUrlTemplate === undefined)
    missing.push('--poll-status-url-pointer');

  if (missing.length > 0)
    return yield* new LocalError('cli_usage', `Polling also needs ${missing.join(', ')}.`, {
      path: missing[0],
      hint: 'Use --poll-status-url-template in place of --poll-status-url-pointer when the reply has only a job id.',
    });
});

/** Maps header or query secret bindings to environment names; names match case-insensitively. */
const parseEnvironmentBindings = Effect.fn('parseEnvironmentBindings')(function* (
  values: readonly string[] | undefined,
  path: CallerPath,
) {
  if (values === undefined || values.length === 0) return undefined;
  const bindings = Object.entries(yield* parseSecretBindings(values, { path }));
  const names = new Set(bindings.map(([target]) => target.toLowerCase()));

  if (names.size !== values.length) {
    return yield* new LocalError('cli_usage', 'A cURL secret binding is duplicated.', { path });
  }

  return Object.fromEntries(bindings.map(([target, reference]) => [target, reference.from_env]));
});

/**
 * Parses `--map-body TARGET=INPUT` pointer pairs. The message names the body field only, because
 * the rest can be a pasted value.
 */
const parseBodyMappings = Effect.fn('parseBodyMappings')(function* (values: readonly string[]) {
  const mappings: NonNullable<CurlImportRequest['placeholders']>[number][] = [];

  for (const value of values) {
    const separator = value.indexOf('=');
    const target = value.slice(0, Math.max(separator, 0));
    const input = value.slice(separator + 1);

    if (target === '' || parseJsonPointer(target) === undefined)
      return yield* new LocalError(
        'cli_usage',
        '--map-body starts with the body field to fill, such as /question.',
        {
          path: '--map-body',
          hint: mapBodyHint('/question'),
          details: { diagnostics: ['invalid_target_pointer'] },
        },
      );

    if (parseJsonPointer(input) === undefined)
      return yield* new LocalError(
        'cli_usage',
        `Could not read what --map-body puts in ${target}.`,
        {
          path: '--map-body',
          hint: mapBodyHint(target),
          details: { diagnostics: ['invalid_input_pointer'] },
        },
      );

    mappings.push({ target_pointer: target, input_pointer: input });
  }

  return mappings;
});

/** Parses a safe integer flag value that must be at least `options.min`. */
const parseInteger = Effect.fn('parseInteger')(function* (
  value: string,
  path: CallerPath,
  options: { min: number },
) {
  const parsed = Number(value);

  if (!Number.isSafeInteger(parsed) || parsed < options.min) {
    return yield* new LocalError(
      'cli_usage',
      `${path} must be an integer of at least ${options.min}.`,
      { path },
    );
  }

  return parsed;
});

/** True when any polling flag was passed, which selects the polling transport. */
const pollingFlagsPresent = (
  options: Omit<CurlImportFields, 'agentId' | 'responsePointer' | 'source'>,
): boolean =>
  [
    options.pollJobIdPointer,
    options.pollStatusPointer,
    options.pollStatusUrlPointer,
    options.pollStatusUrlTemplate,
    options.pollSuccess,
    options.pollFailure,
    options.pollMinimumInterval,
    options.pollMaximumInterval,
    options.idempotencyHeader,
  ].some((value) => value !== undefined);

/** Normalizes cURL import flags through the same request schema as --from-json. */
const createCurlImportRequest = Effect.fn('createCurlImportRequest')(function* (
  fields: CurlImportFields,
) {
  const options = fields;
  const pollingSelected = pollingFlagsPresent(options);

  const successes =
    options.pollSuccess === undefined
      ? undefined
      : yield* parseJsonValues(options.pollSuccess, '--poll-success');

  const failures =
    options.pollFailure === undefined
      ? undefined
      : yield* parseJsonValues(options.pollFailure, '--poll-failure');

  const retries =
    options.retries === undefined
      ? undefined
      : yield* parseInteger(options.retries, '--retries', { min: 0 });

  const retryDelay =
    options.retryDelay === undefined
      ? undefined
      : yield* parseDuration(options.retryDelay, '--retry-delay');

  if (retryDelay !== undefined && retries === undefined) {
    return yield* new LocalError('cli_usage', '--retry-delay requires --retries.', {
      path: '--retry-delay',
    });
  }

  let candidate: CurlImportCandidate = {
    schema: 'tasdiq.command-request',
    command: 'agent.import',
    source: fields.source,
    source_type: 'curl',
    agent_id: fields.agentId,
    bearer_env: fields.bearerEnv,
  };

  if (fields.streamFormat !== undefined) {
    const unused = [
      [fields.responsePointer, '--response-pointer'],
      [fields.errorPointer, '--error-pointer'],
      [fields.tracePointer, '--trace-pointer'],
      [fields.remoteJobIdPointer, '--remote-job-id-pointer'],
      [pollingSelected ? true : undefined, 'polling flags'],
    ].find(([value]) => value !== undefined);

    if (unused !== undefined)
      return yield* new LocalError(
        'cli_usage',
        `--stream-format cannot be combined with ${unused[1]}.`,
      );

    candidate.stream_format = fields.streamFormat;
  } else {
    candidate.extraction = {
      result_pointer: fields.responsePointer ?? DEFAULT_RESPONSE_POINTER,
      error_pointer: fields.errorPointer,
      trace_pointer: fields.tracePointer,
      remote_job_id_pointer: fields.remoteJobIdPointer,
    };
  }

  if (fields.name !== undefined) candidate = { ...candidate, name: fields.name };

  if (options.mapBody !== undefined)
    candidate = { ...candidate, placeholders: yield* parseBodyMappings(options.mapBody) };

  if (options.headerEnv !== undefined)
    candidate = {
      ...candidate,
      header_env: yield* parseEnvironmentBindings(options.headerEnv, '--header-env'),
    };

  if (options.queryEnv !== undefined)
    candidate = {
      ...candidate,
      query_env: yield* parseEnvironmentBindings(options.queryEnv, '--query-env'),
    };

  if (options.allowLiteral !== undefined)
    candidate = { ...candidate, allow_literals: options.allowLiteral };

  if (pollingSelected) {
    yield* assertPollingComplete(options);

    let polling: NonNullable<CurlImportCandidate['polling']> = {
      job_id_pointer: options.pollJobIdPointer,
      status_pointer: options.pollStatusPointer,
      success_values: successes,
      failure_values: failures,
      minimum_interval_ms:
        options.pollMinimumInterval === undefined
          ? undefined
          : yield* parseDuration(options.pollMinimumInterval, '--poll-minimum-interval'),
      maximum_interval_ms:
        options.pollMaximumInterval === undefined
          ? undefined
          : yield* parseDuration(options.pollMaximumInterval, '--poll-maximum-interval'),
    };

    if (options.pollStatusUrlPointer !== undefined)
      polling = { ...polling, status_url_pointer: options.pollStatusUrlPointer };

    if (options.pollStatusUrlTemplate !== undefined)
      polling = { ...polling, status_url_template: options.pollStatusUrlTemplate };

    if (options.idempotencyHeader !== undefined)
      polling = { ...polling, idempotency_header: options.idempotencyHeader };
    candidate.polling = polling;
  }

  if (
    ![
      options.connectTimeout,
      options.firstByteTimeout,
      options.bodyTimeout,
      options.attemptTimeout,
    ].every((value) => value === undefined)
  ) {
    let timeouts: NonNullable<CurlImportRequest['timeouts']> = {};

    if (options.connectTimeout !== undefined)
      timeouts = {
        ...timeouts,
        connect_ms: yield* parseDuration(options.connectTimeout, '--connect-timeout'),
      };

    if (options.firstByteTimeout !== undefined)
      timeouts = {
        ...timeouts,
        first_byte_ms: yield* parseDuration(options.firstByteTimeout, '--first-byte-timeout'),
      };

    if (options.bodyTimeout !== undefined)
      timeouts = {
        ...timeouts,
        idle_ms: yield* parseDuration(options.bodyTimeout, '--body-timeout'),
      };

    if (options.attemptTimeout !== undefined)
      timeouts = {
        ...timeouts,
        attempt_ms: yield* parseDuration(options.attemptTimeout, '--attempt-timeout'),
      };
    candidate = { ...candidate, timeouts: timeouts };
  }

  if (retries !== undefined)
    candidate = {
      ...candidate,
      retry: {
        retries,
        backoff:
          retryDelay === undefined ? { kind: 'none' } : { kind: 'fixed', delay_ms: retryDelay },
      },
    };

  if (options.requestCapBytes !== undefined || options.responseCapBytes !== undefined) {
    let limits: NonNullable<CurlImportRequest['limits']> = {};

    if (options.requestCapBytes !== undefined)
      limits = {
        ...limits,
        request_bytes: yield* parseInteger(options.requestCapBytes, '--request-cap-bytes', {
          min: 1,
        }),
      };

    if (options.responseCapBytes !== undefined)
      limits = {
        ...limits,
        response_bytes: yield* parseInteger(options.responseCapBytes, '--response-cap-bytes', {
          min: 1,
        }),
      };
    candidate = { ...candidate, limits: limits };
  }

  if (options.replace !== undefined) candidate = { ...candidate, replace: options.replace };

  if (options.dryRun !== undefined) candidate = { ...candidate, dry_run: options.dryRun };

  if (options.expectedProjectHash !== undefined)
    candidate = { ...candidate, if_project_hash: options.expectedProjectHash };

  if (options.yes !== undefined) candidate = { ...candidate, yes: options.yes };

  return yield* validateCommandRequest('agent.import', candidate);
});

/**
 * Finds the first sensitive header or query value in a cURL source that has no environment
 * binding yet, so a guided import can ask for one. Returns the name and whether `--allow-literal`
 * could keep the value; the captured value never leaves the parser.
 */
const findUnboundCurlCredential = Effect.fn('findUnboundCurlCredential')(function* (
  source: string,
  bindings: Pick<CurlImportFields, 'allowLiteral' | 'bearerEnv' | 'headerEnv' | 'queryEnv'>,
) {
  const headerSecrets = yield* parseEnvironmentBindings(bindings.headerEnv, '--header-env');
  const querySecrets = yield* parseEnvironmentBindings(bindings.queryEnv, '--query-env');

  // The parser throws its own class; only its credential field names an unbound credential.
  return yield* tryOwned(CurlImportError, () => {
    parseCurlCommand(source, {
      allowLiterals: bindings.allowLiteral,
      bearerEnv: bindings.bearerEnv,
      headerSecrets,
      querySecrets,
    });
  }).pipe(
    Effect.as(undefined),
    Effect.catch((error) => Effect.succeed(error.credential)),
  );
});

export {
  createCurlImportRequest,
  findUnboundCurlCredential,
  pollingFlagsPresent,
  type CurlImportFields,
};
