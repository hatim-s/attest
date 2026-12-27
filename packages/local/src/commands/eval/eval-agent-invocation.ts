import * as Fiber from 'effect/Fiber';
import * as Scope from 'effect/Scope';
import * as Exit from 'effect/Exit';
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import {
  parseWithSchemaSync,
  type AgentResource,
  type AgentRequest,
  type ContractWarning,
} from '@attest/contracts';
import {
  CliCleanupError,
  ProcessCleanupError,
  isSandboxAttemptCleanupError,
  type InvocationResult,
} from '@attest/executor/invoke';
import type { invokeVercelSandboxAgent } from '@attest/executor';
import type { CaseExecution, CaseExecutionBase } from '@attest/runtime';

import { recoverOrdinary } from '../agent/adapter/lifecycle-cause.js';
import { finishWithRelease } from '../../internal/lifecycle-cause.js';
import { LocalError } from '../../errors/index.js';
import { validateNativeAgentResource } from '../agent/authoring/resource-validation.js';
import {
  invocationOutcome,
  invokeResolvedAgent,
  startAgentRuntime,
  startupFailure,
  type AgentRuntime,
} from '../agent/adapter/invoke-resolved-agent.js';
import { sensitiveFieldValues } from '../agent/adapter/evidence-redaction.js';
import { resolveNativeAgent } from '../agent/adapter/resolve-native-agent.js';

type InvocationOptions = {
  agent: AgentResource;
  attemptTimeoutMs: number;
  sandboxArtifactSegment: string;
  signal: AbortSignal;
  workerDirectory?: string;
  writer?: boolean;
};

type EvalInvocation = {
  invocation: InvocationResult;
  startupError: Error | undefined;
  secrets: string[];
};

type EvalAgentInvocation = {
  invoke: (
    request: AgentRequest,
    options: InvocationOptions,
  ) => Effect.Effect<EvalInvocation, Error>;
  cleanup: () => Effect.Effect<void, Error>;
};

/** Builds the case shape runtime consumes from one invocation, original or redacted. */
const caseExecutionFrom = Effect.fn('caseExecutionFrom')(function* (
  invocation: InvocationResult,
  base: Omit<CaseExecutionBase, 'attempts' | 'diagnostics' | 'warnings'>,
): Effect.fn.Return<CaseExecution, LocalError> {
  const common = {
    ...base,
    attempts: invocation.attempts,
    diagnostics: invocation.diagnostics,
    warnings: invocation.warnings,
  };

  if (invocation.status === 'invocation_error') {
    return { ...common, invocationError: invocation.error, outcome: invocationOutcome(invocation) };
  }

  if (invocation.report?.ok !== true) {
    // A successful adapter result must already contain a validated report.
    return yield* Effect.die(
      new LocalError(
        'internal_error',
        'Agent adapter returned an unvalidated successful response.',
      ),
    );
  }

  return {
    ...common,
    outcome: 'completed',
    response: invocation.report.value,
    trace: invocation.report.value.trace,
    warnings: invocation.warnings,
  };
});

/** Resolves and starts one agent runtime; session transports are reused across cases. */
const startRuntime = Effect.fn('startRuntime')(function* (
  agent: AgentResource,
  projectRoot: string,
  signal: AbortSignal,
): Effect.fn.Return<AgentRuntime, Error, Scope.Scope> {
  yield* validateNativeAgentResource(agent);

  return yield* startAgentRuntime(yield* resolveNativeAgent(agent, projectRoot), signal);
});

/** Owns the tested agent and writer transports for the lifetime of a run. */
const createEvalAgentInvocation: (
  projectRoot: string,
  invokeSandbox: typeof invokeVercelSandboxAgent | undefined,
  retainWarning: (warning: ContractWarning) => boolean,
) => Effect.Effect<EvalAgentInvocation, never, Scope.Scope> = Effect.fn(
  'createEvalAgentInvocation',
)(function* (
  projectRoot: string,
  invokeSandbox: typeof invokeVercelSandboxAgent | undefined,
  retainWarning: (warning: ContractWarning) => boolean,
): Effect.fn.Return<EvalAgentInvocation, never, Scope.Scope> {
  const scope = yield* Effect.scope;
  const runtimes = new Map<string, Fiber.Fiber<AgentRuntime, Error>>();
  let sandboxCleanupUncertain = false;
  const sandboxReleaseCauses: Cause.Cause<Error>[] = [];

  const writerStartupFailures = new Set<Fiber.Fiber<AgentRuntime, Error>>();

  const runtimeFor = ({ agent, signal, writer }: InvocationOptions) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        if (sandboxCleanupUncertain)
          return yield* new LocalError('run_failed', 'Sandbox cleanup was not confirmed.');
        const key = writer ? `writer:${agent.id}` : agent.id;
        let fiber = runtimes.get(key);

        if (fiber === undefined) {
          fiber = yield* Effect.forkIn(
            Scope.provide(startRuntime(agent, projectRoot, signal), scope),
            scope,
          );
          runtimes.set(key, fiber);
        }

        const running = fiber;

        return yield* restore(
          writer
            ? recoverOrdinary(Fiber.join(running), (error) => {
                writerStartupFailures.add(running);

                return Effect.fail(error);
              })
            : Fiber.join(running),
        );
      }),
    );

  const invoke = Effect.fn('invokeEvalAgent')(function* (
    request: AgentRequest,
    options: InvocationOptions,
  ): Effect.fn.Return<EvalInvocation, Error> {
    const started = performance.now();
    let runtime: AgentRuntime | undefined;
    let startupError: Error | undefined;

    const invocation = yield* recoverOrdinary(
      Effect.gen(function* () {
        runtime = yield* runtimeFor(options);

        return yield* invokeResolvedAgent(runtime, request, {
          ...options,
          invokeSandbox,
          projectRoot,
        });
      }),
      (error, cause) => {
        startupError = error;

        return Effect.succeed(startupFailure(error, performance.now() - started, cause));
      },
    );

    const warnings = invocation.warnings.filter(retainWarning);

    if (warnings.length !== invocation.warnings.length) {
      invocation.warnings = warnings;
      const lastAttempt = invocation.attempts.at(-1);

      if (lastAttempt !== undefined) lastAttempt.warnings = warnings;
    }

    const cleanupSecrets: string[] = [];

    if (invocation.status === 'invocation_error') {
      const cause = invocation.error.cause;

      if (cause instanceof CliCleanupError && cause.attempt?.status === 'ok')
        cleanupSecrets.push(
          ...sensitiveFieldValues(parseWithSchemaSync(Schema.Json, cause.attempt.raw)),
        );

      if (isSandboxAttemptCleanupError(cause)) {
        sandboxReleaseCauses.push(cause.cleanupCause);
        const completed = cause.attempt;

        if (completed.status === 'ok')
          cleanupSecrets.push(
            ...sensitiveFieldValues(parseWithSchemaSync(Schema.Json, completed.raw)),
          );
      }
    }

    if (invocation.diagnostics.sandboxCleanupConfirmed === false) sandboxCleanupUncertain = true;

    return {
      invocation,
      startupError,
      secrets: [
        ...cleanupSecrets,
        ...(runtime?.resolved.secrets ?? []),
        ...sensitiveFieldValues(parseWithSchemaSync(Schema.Json, request)),
        ...(invocation.status === 'ok' && invocation.report?.ok
          ? sensitiveFieldValues(parseWithSchemaSync(Schema.Json, invocation.report.value))
          : []),
      ],
    };
  });

  /** Joins acquisitions and observes every session close before the store can close. */
  const cleanup = () =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        const acquired = yield* Effect.forEach([...runtimes.values()], (fiber) =>
          Effect.map(Fiber.await(fiber), (exit) => ({ fiber, exit })),
        );

        const releases = yield* Effect.forEach(acquired, ({ exit }) =>
          Exit.isSuccess(exit) && exit.value.kind === 'session'
            ? Effect.exit(
                recoverOrdinary(exit.value.session.close(), (error) => {
                  if (error instanceof ProcessCleanupError && error.completed?.status === 'ok') {
                    const warnings = error.confirmationWarnings();

                    if (warnings !== undefined) {
                      for (const warning of warnings.filter(retainWarning)) {
                        if (warning.code !== 'process_observer_missing')
                          process.emitWarning(warning.message);
                      }

                      return Effect.void;
                    }
                  }

                  return Effect.fail(error);
                }),
              )
            : Effect.succeed(Exit.void),
        );

        const sandbox = sandboxCleanupUncertain
          ? Exit.fail(
              new LocalError(
                'run_failed',
                'One or more Vercel sandbox cleanups were not confirmed.',
              ),
            )
          : Exit.void;

        const failures = [
          ...sandboxReleaseCauses.map(Exit.failCause),
          ...acquired.flatMap(({ fiber, exit }) =>
            !writerStartupFailures.has(fiber) && Exit.isFailure(exit) ? [exit] : [],
          ),
          ...releases,
          sandbox,
        ].filter(Exit.isFailure);

        if (
          failures.length > 0 &&
          failures.every(
            (exit) => exit.cause.reasons.length === 1 && Cause.isFailReason(exit.cause.reasons[0]!),
          )
        ) {
          const errors = failures.flatMap((exit) =>
            exit.cause.reasons.flatMap((reason) =>
              Cause.isFailReason(reason) ? [reason.error] : [],
            ),
          );

          return yield* Effect.fail(new AggregateError(errors, 'Eval agent cleanup failed.'));
        }

        return yield* finishWithRelease(Exit.void, failures);
      }),
    );

  return { invoke, cleanup };
});

export { caseExecutionFrom, createEvalAgentInvocation };
