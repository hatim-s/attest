import * as Cause from 'effect/Cause';
import * as Context from 'effect/Context';
import * as Exit from 'effect/Exit';
import { processCleanupWarnings, type ProcessCleanup } from '../../internal/process-tree.js';
import { AgentInvocationError, type AgentInvocationErrorOptions } from '../../errors.js';
import type { InvocationResult } from '../../types.js';

/** Indicates that the owned child closed, but its descendants could not be verified. */
class ProcessConfirmationError extends AgentInvocationError {
  constructor(readonly cleanup: ProcessCleanup) {
    super('network', 'Managed process cleanup could not be confirmed.', {
      applicationStarted: true,
    });
  }
}

/** Retains all release outcomes and the last completed invocation after unconfirmed cleanup. */
class ProcessCleanupError extends AgentInvocationError {
  constructor(
    readonly exits: readonly Exit.Exit<unknown, unknown>[],
    readonly completed?: InvocationResult,
    options?: AgentInvocationErrorOptions,
  ) {
    super('network', 'Managed process cleanup could not be confirmed.', {
      applicationStarted: true,
      cause: exits,
      ...options,
    });
  }

  /** Returns warnings only when every failing release step was child-tree confirmation. */
  confirmationWarnings() {
    const failures = this.exits.flatMap((exit) => (Exit.isFailure(exit) ? exit.cause.reasons : []));

    if (failures.length === 0) return undefined;

    const warnings = failures.flatMap((reason) =>
      Cause.isFailReason(reason) && reason.error instanceof ProcessConfirmationError
        ? processCleanupWarnings(reason.error.cleanup, 'Managed agent')
        : [],
    );

    if (
      !failures.every(
        (reason) => Cause.isFailReason(reason) && reason.error instanceof ProcessConfirmationError,
      )
    )
      return undefined;

    return warnings;
  }

  protected override rebuild(options: AgentInvocationErrorOptions): ProcessCleanupError {
    return new ProcessCleanupError(this.exits, this.completed, options);
  }
}

/** Attaches owned cleanup evidence without replacing a primary failure, defect or interruption. */
class ProcessCleanupDiagnostics extends Context.Service<
  ProcessCleanupDiagnostics,
  Cause.Cause<unknown>
>()('attest/executor/ProcessCleanupDiagnostics') {}

export { ProcessCleanupError, ProcessCleanupDiagnostics, ProcessConfirmationError };
