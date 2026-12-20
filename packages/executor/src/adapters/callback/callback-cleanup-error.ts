import { AgentInvocationError, type AgentInvocationErrorOptions } from '../../errors.js';
import type { InvocationResult } from '../../types.js';

/** Retains the complete invocation when releasing its callback registration or signal fails. */
class CallbackCleanupError extends AgentInvocationError {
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

  protected override rebuild(options: AgentInvocationErrorOptions): CallbackCleanupError {
    return new CallbackCleanupError(this.cleanupError, this.result, options);
  }
}

export { CallbackCleanupError };
