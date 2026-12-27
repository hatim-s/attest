import type { JsonValue, LeafAssertionCheck } from '@attest/contracts';

/** One leaf check's verdict; the reason explains a failure. */
type CheckEvaluation = {
  passed: boolean;
  reason?: string;
  comparison?: {
    operator: 'equals' | 'contains';
    path: string;
    actual: JsonValue;
    expected: JsonValue;
  };
};

/** A check on tools or spans cannot pass without evidence, whatever the agent did. */
const NO_TRACE_REASON =
  'no trace emitted: the agent response has no `trace`, so its tool calls and spans are unknown';

/** Selects one leaf check's payload by its key, for example `LeafCheck<'regex'>`. */
type LeafCheck<Key extends string> = LeafAssertionCheck extends infer Check
  ? Check extends Record<Key, infer Payload>
    ? Payload
    : never
  : never;

export { NO_TRACE_REASON, type CheckEvaluation, type LeafCheck };
