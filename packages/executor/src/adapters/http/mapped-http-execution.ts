import * as Effect from 'effect/Effect';
import { httpDelay } from './http-effects.js';
import { requestJson } from './http-client.js';
import { createHash } from 'node:crypto';

import type { AgentResponseCandidate } from '../../internal/agent-response-candidate.js';
import {
  readJsonPointer,
  AGENT_PROTOCOL,
  isNumber,
  isString,
  type AgentRequest,
  type JsonValue,
} from '@attest/contracts';

import { AgentInvocationError, abortedError } from '../../errors.js';
import { startTimer } from '../../internal/elapsed.js';
import { createFailedAttempt } from '../../internal/failed-attempt.js';
import { parseJson } from '../../internal/json-value.js';
import { extractRemoteError } from '../../internal/remote-error.js';
import { retryBackoffDelay } from '../../internal/retry-backoff.js';
import type { InvocationAttempt } from '../../types.js';
import type { HttpClientPolicy, HttpJsonResponse, HttpJsonTransport } from './http-client.js';
import type { MaterializedHttpRequest } from './request-template.js';
import { redactTransportText } from './redaction.js';
import { parseRetryAfter } from './retry-after.js';
import type { HttpAgentResource } from './mapped-http-adapter.js';

/**
 * How a direct or polling exchange ended, with the timing of its last request. A failure carries
 * that request's duration because the invocation may have spanned several requests.
 */
type ExchangeOutcome =
  | { ok: true; durationMs: number; remoteJobId?: string | number; response: HttpJsonResponse }
  | { ok: false; durationMs: number; error: AgentInvocationError };

/** Shared state of one mapped exchange: retry budget, deadlines, and retained failed attempts. */
type ExchangeContext = {
  retry: HttpAgentResource['retry'];
  policy: HttpClientPolicy;
  signal: AbortSignal;
  retryAttempts: InvocationAttempt[];
  requestJson?: HttpJsonTransport;
};

const REMOTE_ERROR_FALLBACK = 'The mapped HTTP agent reported an error.';

/** Redacts secret representations from extracted JSON before it becomes persisted evidence. */
const redactExtractedJson = (value: JsonValue, secrets: readonly string[]): JsonValue =>
  parseJson(redactTransportText(JSON.stringify(value), secrets));

/** Keeps the HTTP receipt beside a mapping error once the request reached the agent. */
const mappingError = (response: HttpJsonResponse, message: string): AgentInvocationError =>
  new AgentInvocationError('invalid_envelope', message, {
    httpStatus: response.status,
    rawExcerpt: response.rawExcerpt,
    applicationStarted: true,
  });

/** Extracts an optional provider correlation id without accepting structured secret-bearing data. */
const extractRemoteJobId = (
  response: HttpJsonResponse,
  pointer: string | undefined,
): string | number | undefined => {
  const value = readJsonPointer(response.raw, pointer);

  if (value === undefined || value === null) return undefined;

  if (!isString(value) && !isNumber(value)) {
    throw mappingError(
      response,
      `Mapped HTTP remote job id pointer ${JSON.stringify(pointer)} must select a string or number.`,
    );
  }

  return value;
};

/**
 * Maps a foreign JSON response onto a candidate native envelope. The caller validates the
 * candidate with parseAgentResponse, so extraction only has to place values correctly.
 */
const extractAgentResponse = (
  response: HttpJsonResponse,
  extraction: HttpAgentResource['transport']['extraction'],
  secrets: readonly string[],
): AgentResponseCandidate => {
  const { raw } = response;
  const error = readJsonPointer(raw, extraction.error_pointer);
  const trace = readJsonPointer(raw, extraction.trace_pointer);

  if (error !== undefined && error !== null) {
    const extractedError = extractRemoteError(error, REMOTE_ERROR_FALLBACK);

    const candidate: AgentResponseCandidate = {
      protocol: AGENT_PROTOCOL,
      error: { message: redactTransportText(extractedError.message, secrets) },
    };

    if (extractedError.code !== undefined && candidate.error !== undefined) {
      candidate.error = {
        ...candidate.error,
        code: redactTransportText(extractedError.code, secrets),
      };
    }

    if (trace !== undefined) candidate.trace = redactExtractedJson(trace, secrets);

    return candidate;
  }

  const result = readJsonPointer(raw, extraction.result_pointer);

  if (result === undefined) {
    throw mappingError(
      response,
      `Mapped HTTP result pointer ${JSON.stringify(extraction.result_pointer)} found nothing.`,
    );
  }

  const candidate: AgentResponseCandidate = { protocol: AGENT_PROTOCOL, output: result };

  if (trace !== undefined) candidate.trace = redactExtractedJson(trace, secrets);

  return candidate;
};

const retryableStatus = (status: number): boolean =>
  status === 408 || status === 429 || status >= 500;

const retryableTransportError = (error: AgentInvocationError): boolean =>
  error.applicationStarted !== true && (error.code === 'network' || error.code === 'timeout');

const attemptFromError = (error: AgentInvocationError, durationMs: number): InvocationAttempt =>
  createFailedAttempt(error, {
    diagnostics: error.httpStatus === undefined ? {} : { httpStatus: error.httpStatus },
    durationMs,
    rawExcerpt: error.rawExcerpt,
  });

/** Classifies an unexpected throw; `transport` names the adapter in the message. */
const normalizeFailure = (
  cause: unknown,
  context: {
    transport: 'Mapped HTTP' | 'Callback agent';
    signal: AbortSignal;
    callerSignal: AbortSignal | undefined;
  },
): AgentInvocationError => {
  if (cause instanceof AgentInvocationError) return cause;

  if (context.callerSignal?.aborted === true || context.signal.aborted) {
    return abortedError(context.callerSignal, `${context.transport} invocation`, { cause });
  }

  return new AgentInvocationError('network', `${context.transport} transport failed.`, { cause });
};

const statusError = (response: HttpJsonResponse): AgentInvocationError =>
  new AgentInvocationError('http_status', `Mapped HTTP returned status ${response.status}.`, {
    httpStatus: response.status,
    rawExcerpt: response.rawExcerpt,
  });

type RetryRules = {
  /** Whether a retryable failure may be retried at all; submits need an idempotency key. */
  allowRetry: boolean;
  /** Delay before retry `retry`, given the failed response's Retry-After header if any. */
  delayFor: (retry: number, retryAfter: string | undefined) => number;
};

/** A failed try and what the retry rules need to decide whether to replay it. */
type RequestFailure = { error: AgentInvocationError; retryable: boolean; retryAfter?: string };

const isSuccessStatus = (status: number): boolean => status >= 200 && status < 300;

/**
 * Sends one request until it succeeds, retrying transient transport failures and retryable
 * statuses within the authored budget. Failed tries are kept as attempts on the context.
 */
const requestWithRetries = Effect.fn('http.requestWithRetries')(function* (
  request: MaterializedHttpRequest,
  context: ExchangeContext,
  rules: RetryRules,
): Effect.fn.Return<ExchangeOutcome, AgentInvocationError> {
  const { policy, retryAttempts, signal } = context;
  const retries = context.retry?.retries ?? 0;

  for (let retry = 0; ; retry += 1) {
    const attemptDuration = startTimer();
    let failure: RequestFailure;

    const transport = context.requestJson ?? requestJson;
    const result = yield* Effect.result(transport(request, policy));

    if (result._tag === 'Success') {
      const response = result.success;

      if (isSuccessStatus(response.status))
        return { ok: true, durationMs: attemptDuration(), response };
      failure = {
        error: statusError(response),
        retryable: retryableStatus(response.status),
        retryAfter: response.headers['retry-after'],
      };
    } else {
      const error = result.failure;
      failure = { error, retryable: retryableTransportError(error) };
    }

    const durationMs = attemptDuration();

    if (!rules.allowRetry || retry >= retries || !failure.retryable) {
      return { ok: false, durationMs, error: failure.error };
    }

    retryAttempts.push(attemptFromError(failure.error, durationMs));
    yield* httpDelay(rules.delayFor(retry, failure.retryAfter), signal, policy.callerSignal);
  }
});

/**
 * Adds the idempotency key a server uses to drop a replayed submission. The key is derived from
 * the run and case ids, so every retry of one case sends the same value.
 */
const setIdempotencyHeader = (
  headers: Record<string, string>,
  headerName: string,
  request: AgentRequest,
): void => {
  const duplicate = Object.keys(headers).some(
    (name) => name.toLowerCase() === headerName.toLowerCase(),
  );

  if (duplicate) {
    throw new AgentInvocationError('invalid_envelope', 'Idempotency header mapping is ambiguous.');
  }

  headers[headerName] = createHash('sha256')
    .update(`${request.run_id}:${request.case_id}`)
    .digest('hex');
};

/** Sends a direct request, honoring Retry-After before the authored backoff. */
const runDirect = (
  materialized: MaterializedHttpRequest,
  context: ExchangeContext,
): Effect.Effect<ExchangeOutcome, AgentInvocationError> =>
  requestWithRetries(materialized, context, {
    allowRetry: true,
    delayFor: (retry, retryAfter) =>
      parseRetryAfter(retryAfter) ?? retryBackoffDelay(context.retry?.backoff, retry),
  });

export {
  REMOTE_ERROR_FALLBACK,
  attemptFromError,
  extractAgentResponse,
  extractRemoteJobId,
  mappingError,
  normalizeFailure,
  requestWithRetries,
  runDirect,
  setIdempotencyHeader,
  type ExchangeContext,
  type ExchangeOutcome,
};
