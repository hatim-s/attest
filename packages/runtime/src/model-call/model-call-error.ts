import type { JsonValue } from '@attest/contracts';

/** Stable failure classes shared by model consumers, before their own error mapping. */
type ModelCallCode =
  | 'invalid_model'
  | 'missing_credentials'
  | 'sdk_unavailable'
  | 'provider_error'
  | 'invalid_output'
  | 'cancelled'
  | 'timeout';

type ModelCallErrorOptions = ErrorOptions & { details?: JsonValue };

/** Carries the provider's reason and the call evidence when dispatch has begun. */
class ModelCallError extends Error {
  readonly details: JsonValue | undefined;

  constructor(
    readonly code: ModelCallCode,
    message: string,
    options?: ModelCallErrorOptions,
  ) {
    super(message, options);
    this.details = options?.details;
  }
}

export { ModelCallError, type ModelCallCode };
