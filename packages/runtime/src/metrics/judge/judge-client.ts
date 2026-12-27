import type * as Effect from 'effect/Effect';
import type { JsonValue, MetricRequest } from '@attest/contracts';

import type { ModelCallOptions } from '../../model-call/model-call-policy.js';
import type { JudgeOutcome } from './judge-outcome-schema.js';

/** Describes the case-local evidence sent across the provider-agnostic judge boundary. */
type JudgeRequest = {
  model: string;
  rubric: string;
  document: {
    input: JsonValue;
    output: JsonValue | undefined;
    expected: JsonValue | undefined;
    history?: NonNullable<MetricRequest['case']['story']>['history'];
    traceSummary: string | undefined;
  };
};

/** Lets provider adapters own cancellation and deadlines without leaking SDK types into metric semantics. */
type JudgeCallOptions = ModelCallOptions;

/**
 * Provider-agnostic judge boundary: one rubric scoring call. Kept SDK-free so adapters are swappable
 * (TanStack AI today) without touching metric semantics.
 */
interface JudgeClient {
  scoreRubric(
    request: JudgeRequest,
    options?: JudgeCallOptions,
  ): Effect.Effect<JudgeOutcome, Error>;
}

export { type JudgeCallOptions, type JudgeClient, type JudgeRequest };
