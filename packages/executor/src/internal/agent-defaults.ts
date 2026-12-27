import { DEFAULT_REQUEST_BYTES, type AgentResource } from '@attest/contracts';

/** Limits applied when an agent resource leaves the corresponding timeout or cap unset. */
const DEFAULT_ATTEMPT_MS = 60_000;

const DEFAULT_CONNECT_MS = 10_000;

const DEFAULT_RESPONSE_BYTES = 10 * 1024 * 1024;

const DEFAULT_EVENT_COUNT = 10_000;

const DEFAULT_EVENT_BYTES = 1024 * 1024;

const DEFAULT_TOTAL_EVIDENCE_BYTES = 10 * 1024 * 1024;

const DEFAULT_STDERR_BYTES = 16 * 1024;

const DEFAULT_ARTIFACT_COUNT = 64;

const DEFAULT_ARTIFACT_BYTES = 4 * 1024 * 1024;

const DEFAULT_TOTAL_ARTIFACT_BYTES = 16 * 1024 * 1024;

const DEFAULT_TERMINATION_GRACE_MS = 5_000;

/** Resolves transport deadlines while retaining an optional whole-run limit. */
const resolveTimeouts = (timeouts: AgentResource['timeouts']) => {
  const attemptMs = timeouts?.attempt_ms ?? DEFAULT_ATTEMPT_MS;

  return {
    attemptMs,
    connectMs: timeouts?.connect_ms ?? DEFAULT_CONNECT_MS,
    firstByteMs: timeouts?.first_byte_ms ?? attemptMs,
    idleMs: timeouts?.idle_ms ?? attemptMs,
    runMs: timeouts?.run_ms,
  };
};

export {
  resolveTimeouts,
  DEFAULT_ARTIFACT_BYTES,
  DEFAULT_ARTIFACT_COUNT,
  DEFAULT_EVENT_BYTES,
  DEFAULT_EVENT_COUNT,
  DEFAULT_REQUEST_BYTES,
  DEFAULT_RESPONSE_BYTES,
  DEFAULT_STDERR_BYTES,
  DEFAULT_TERMINATION_GRACE_MS,
  DEFAULT_TOTAL_ARTIFACT_BYTES,
  DEFAULT_TOTAL_EVIDENCE_BYTES,
};
