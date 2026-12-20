import type * as Cause from 'effect/Cause';
import * as Data from 'effect/Data';

import type { InvocationAttempt } from '../../types.js';

/** Retains successful attempt evidence when releasing its abort listener fails. */
class SandboxAttemptCleanupError extends Data.TaggedError('SandboxAttemptCleanupError')<{
  attempt: InvocationAttempt;
  cleanupCause: Cause.Cause<never>;
}> {}

/** Identifies executor-owned completed sandbox attempts without exposing tag-string casts. */
const isSandboxAttemptCleanupError = (error: unknown): error is SandboxAttemptCleanupError =>
  error instanceof SandboxAttemptCleanupError;

export { isSandboxAttemptCleanupError, SandboxAttemptCleanupError };
