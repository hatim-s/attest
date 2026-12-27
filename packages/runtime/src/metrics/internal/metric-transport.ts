import type * as Effect from 'effect/Effect';
import type { MetricRequest } from '@attest/contracts';
import { BoundedHead, markCut, redactCutText } from '@attest/executor/invoke';

import type { MetricErrorInfo } from '../metric-evaluation.js';
import type { CommandMetricDefinition } from '../metric-definitions.js';
import type { AbortReason } from '../../internal/abort-signal.js';

/** Limits and cancellation shared by the command and HTTP transports once defaults are applied. */
type MetricTransportOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  outputCapBytes: number;
  /** Values to hide in stderr. Only its reader knows where the cap cut it. */
  secrets?: readonly string[];
  signal?: AbortSignal;
  timeoutMs: number;
};

/** Keeps transport errors separate from successful response text. */
type MetricTransportOutcome = { ok: true; text: string } | { ok: false; error: MetricErrorInfo };

/**
 * Runs a command in the caller's execution environment and returns its bounded protocol output.
 * It takes the request object so it can write the artifacts as files and set `artifact_dir`.
 */
type CommandMetricTransport = (
  definition: CommandMetricDefinition,
  request: MetricRequest,
  options: MetricTransportOptions,
) => Effect.Effect<MetricTransportOutcome, Error>;

const MAXIMUM_STDERR_BYTES = 4 * 1024;

/** Collects the first stderr bytes of a metric command. */
const createStderrHead = (): BoundedHead => new BoundedHead(MAXIMUM_STDERR_BYTES);

/** Builds the stderr evidence of a failed command, or undefined when it wrote none. */
const stderrDetails = (
  head: BoundedHead,
  secrets: readonly string[] = [],
): { stderr: string } | undefined => {
  const stderr = head.read();

  return stderr === undefined ? undefined : { stderr: markCut(redactCutText(stderr, secrets)) };
};

/** Drops unset variables because spawners and case environments take a plain string record. */
const definedEnvironment = (env: NodeJS.ProcessEnv): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );

/** Builds the metric error for a deadline or caller cancellation, identical across transports. */
const abortedMetricError = (reason: AbortReason, timeoutMs: number): MetricErrorInfo =>
  reason === 'timeout'
    ? { code: 'exec_timeout', message: `Metric execution exceeded ${timeoutMs} ms.` }
    : { code: 'metric_cancelled', message: 'Metric execution was cancelled.' };

export {
  abortedMetricError,
  createStderrHead,
  definedEnvironment,
  stderrDetails,
  type MetricTransportOptions,
  type MetricTransportOutcome,
  type CommandMetricTransport,
};
