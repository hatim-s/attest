import { shellWord } from '../shared/shell-word.js';
import type { AgentRequest } from './types.js';

type CurlImportRequest = Extract<AgentRequest<'agent.import'>, { source_type: 'curl' }>;

/** Where the answer is read from when an import does not say. */
const DEFAULT_RESPONSE_POINTER = '/answer';

type FlagValue = string | number | undefined;

const milliseconds = (value: number | undefined): string | undefined =>
  value === undefined ? undefined : `${String(value)}ms`;

/** Writes `NAME=VARIABLE` pairs. A request holds the names of variables and never their values. */
const pairs = (bindings: Readonly<Record<string, string>> = {}): string[] =>
  Object.entries(bindings).map(([name, variable]) => `${name}=${variable}`);

/** The limits that have a flag. */
const FLAG_LIMITS = new Set(['request_bytes', 'response_bytes']);

/** Whether a request has a setting that only `--from-json` can pass, so no flags can repeat it. */
const needsJson = ({ limits = {}, retry, timeouts }: CurlImportRequest): boolean =>
  timeouts?.run_ms !== undefined ||
  retry?.backoff.kind === 'exponential' ||
  Object.entries(limits).some(([name, limit]) => limit !== undefined && !FLAG_LIMITS.has(name));

/**
 * Writes the command that imports the same cURL request again. It repeats every setting of the
 * first import, because `--replace` resets what is left out. Returns nothing when flags cannot
 * express the request.
 */
const curlImportCommand = (
  request: CurlImportRequest,
  { mapBody, project }: { mapBody?: string; project?: string } = {},
): string | undefined => {
  if (needsJson(request)) return undefined;
  const { limits, retry, source, timeouts } = request;
  const extraction = 'extraction' in request ? request.extraction : undefined;
  const polling = 'polling' in request ? request.polling : undefined;
  const json = (values: readonly unknown[] = []) => values.map((value) => JSON.stringify(value));

  const flags: readonly (readonly [string, FlagValue | readonly string[]])[] = [
    ['--type', /\.curl$/iu.test(source) ? undefined : 'curl'],
    ['--as', request.agent_id],
    ['--name', request.name],
    ['--project', project],
    ['--bearer-env', request.bearer_env],
    ['--header-env', pairs(request.header_env)],
    ['--query-env', pairs(request.query_env)],
    ['--allow-literal', request.allow_literals],
    ['--map-body', mapBody],
    ['--stream-format', 'stream_format' in request ? request.stream_format : undefined],
    [
      '--response-pointer',
      extraction?.result_pointer === DEFAULT_RESPONSE_POINTER
        ? undefined
        : extraction?.result_pointer,
    ],
    ['--error-pointer', extraction?.error_pointer],
    ['--trace-pointer', extraction?.trace_pointer],
    ['--remote-job-id-pointer', extraction?.remote_job_id_pointer],
    ['--poll-job-id-pointer', polling?.job_id_pointer],
    ['--poll-status-url-pointer', polling?.status_url_pointer],
    ['--poll-status-url-template', polling?.status_url_template],
    ['--poll-status-pointer', polling?.status_pointer],
    ['--poll-success', json(polling?.success_values)],
    ['--poll-failure', json(polling?.failure_values)],
    ['--poll-minimum-interval', milliseconds(polling?.minimum_interval_ms)],
    ['--poll-maximum-interval', milliseconds(polling?.maximum_interval_ms)],
    ['--idempotency-header', polling?.idempotency_header],
    ['--connect-timeout', milliseconds(timeouts?.connect_ms)],
    ['--first-byte-timeout', milliseconds(timeouts?.first_byte_ms)],
    ['--body-timeout', milliseconds(timeouts?.idle_ms)],
    ['--attempt-timeout', milliseconds(timeouts?.attempt_ms)],
    ['--retries', retry?.retries],
    [
      '--retry-delay',
      milliseconds(retry?.backoff.kind === 'fixed' ? retry.backoff.delay_ms : undefined),
    ],
    ['--request-cap-bytes', limits?.request_bytes],
    ['--response-cap-bytes', limits?.response_bytes],
  ];

  const words = flags.flatMap(([flag, value]) =>
    [value ?? []].flat().flatMap((each) => [flag, shellWord(String(each))]),
  );

  // What came from stdin is gone, so the reader has to name a file.
  const file = source === '-' ? '<file>' : shellWord(source);

  return ['tasdiq agent import', file, ...words, '--replace'].join(' ');
};

export { DEFAULT_RESPONSE_POINTER, curlImportCommand };
