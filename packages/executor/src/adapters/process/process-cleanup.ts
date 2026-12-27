import type { ContractWarning } from '@tasdiq/contracts';
import * as Cause from 'effect/Cause';
import * as Context from 'effect/Context';
import * as Exit from 'effect/Exit';
import { processCleanupWarnings, type ProcessCleanup } from '../../internal/process-tree.js';
import { AgentInvocationError, type AgentInvocationErrorOptions } from '../../errors.js';
import type { InvocationResult } from '../../types.js';

/** Indicates that the owned child closed, but its descendants could not be verified. */
class ProcessConfirmationError extends AgentInvocationError {
  readonly cleanupConfirmed = false;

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

  /** Lets run owners distinguish unavailable confirmation from a failed release. */
  get cleanupConfirmed(): false | undefined {
    if (this.confirmationWarnings() !== undefined) return false;
  }

  /** Returns warnings only when every failing release step was child-tree confirmation. */
  confirmationWarnings(): ContractWarning[] | undefined {
    const confirmationFailures: ProcessConfirmationError[] = [];

    for (const exit of this.exits) {
      if (Exit.isSuccess(exit)) continue;

      for (const reason of exit.cause.reasons) {
        if (!Cause.isFailReason(reason) || !(reason.error instanceof ProcessConfirmationError))
          return undefined;
        confirmationFailures.push(reason.error);
      }
    }

    if (confirmationFailures.length === 0) return undefined;

    return confirmationFailures.flatMap((error) =>
      processCleanupWarnings(error.cleanup, 'Managed agent'),
    );
  }

  protected override rebuild(options: AgentInvocationErrorOptions): ProcessCleanupError {
    return new ProcessCleanupError(this.exits, this.completed, options);
  }
}

/** Attaches owned cleanup evidence without replacing a primary failure, defect or interruption. */
class ProcessCleanupDiagnostics extends Context.Service<
  ProcessCleanupDiagnostics,
  Cause.Cause<unknown>
>()('tasdiq/executor/ProcessCleanupDiagnostics') {}

export { ProcessCleanupError, ProcessCleanupDiagnostics, ProcessConfirmationError };
