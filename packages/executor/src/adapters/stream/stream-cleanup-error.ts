import { AgentInvocationError, type AgentInvocationErrorOptions } from '../../errors.js';
import type { InvocationResult } from '../../types.js';

/** Retains the invocation result when disposing its outer signal ownership fails. */
class StreamCleanupError extends AgentInvocationError {
  constructor(
    readonly cleanupError: AgentInvocationError,
    readonly result: InvocationResult,
    options?: AgentInvocationErrorOptions,
  ) {
    super(cleanupError.code, cleanupError.message, {
      cause: cleanupError.cause,
      applicationStarted: true,
      httpStatus: cleanupError.httpStatus,
      rawExcerpt: cleanupError.rawExcerpt,
      ...options,
    });
  }

  protected override rebuild(options: AgentInvocationErrorOptions): StreamCleanupError {
    return new StreamCleanupError(this.cleanupError, this.result, options);
  }
}

export { StreamCleanupError };
