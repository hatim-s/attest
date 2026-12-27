import { createRunWarnings } from './run-warnings.js';
import type * as Scope from 'effect/Scope';
import * as Exit from 'effect/Exit';
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';

import {
  parseWithSchemaSync,
  AGENT_PROTOCOL,
  isAgentErrorResponse,
  type AgentRequest,
  type ContractWarning,
  type EvalRun,
} from '@attest/contracts';
import type { CacheStore } from '@attest/core';
import type { invokeVercelSandboxAgent } from '@attest/executor';
import {
  EvalCaseStageError,
  type CaseExecution,
  type EvalCaseExecutionContext,
  type EvalCaseRunner,
  type EvalCaseRunnerResult,
} from '@attest/runtime';

import { recoverOrdinary } from '../agent/adapter/lifecycle-cause.js';
import { finishWithRelease } from '../../internal/lifecycle-cause.js';
import { LocalError } from '../../errors/index.js';
import {
  redactAgentRequest,
  redactCaseDefinition,
  redactInvocation,
  sensitiveFieldValues,
} from '../agent/adapter/evidence-redaction.js';
import { caseExecutionFrom, createEvalAgentInvocation } from './eval-agent-invocation.js';
import type { ResolvedEvalCaseInput } from './eval-resolver.js';
import { createEvalMetricEvaluator } from './eval-metric-runner.js';
import { resolveBoundSecrets } from './eval-bound-secrets.js';
import { generateTurn } from './eval-turn-writer.js';
import { executeStory, failUnstartedStory } from './eval-story.js';
import { createEvalLifecycle } from './eval-lifecycle.js';
import { resolveRunSecrets } from './eval-run-secrets.js';

const LIFECYCLE_ERROR_LIMIT = 4096;

const TRUNCATED_SUFFIX = ' [truncated]';

/** Appends a local lifecycle failure to fresh result and diagnostics objects. */
const appendLifecycleFailure = (
  result: EvalCaseRunnerResult,
  cause: unknown,
): EvalCaseRunnerResult => {
  const message = cause instanceof Error ? cause.message : 'The eval case lifecycle failed.';

  const messages = [
    ...new Set(
      [result.execution.diagnostics.lifecycleError, message].filter(
        (value): value is string => value !== undefined && value.length > 0,
      ),
    ),
  ];

  const combined = messages.join(' ');

  const lifecycleError =
    combined.length <= LIFECYCLE_ERROR_LIMIT
      ? combined
      : `${combined.slice(0, LIFECYCLE_ERROR_LIMIT - TRUNCATED_SUFFIX.length)}${TRUNCATED_SUFFIX}`;

  return {
    execution: {
      ...result.execution,
      diagnostics: { ...result.execution.diagnostics, lifecycleError },
    },
    metrics: [...result.metrics],
  };
};

/** Builds the engine runner that reuses per-run transports and evaluates current metrics per completed case. */
const createEvalCaseRunner = Effect.fn('createEvalCaseRunner')(function* (
  projectRoot: string,
  cacheStore: CacheStore,
  run: EvalRun,
  {
    cases = [],
    invokeSandbox,
  }: {
    /** Every case of the run, so a failed hook cannot repeat a value bound to one of them. */
    cases?: readonly ResolvedEvalCaseInput[];
    invokeSandbox?: typeof invokeVercelSandboxAgent;
  } = {},
): Effect.fn.Return<EvalCaseRunner<ResolvedEvalCaseInput>, never, Scope.Scope> {
  const runWarnings = createRunWarnings();

  const agentInvocation = yield* createEvalAgentInvocation(projectRoot, invokeSandbox, runWarnings);

  const metricEvaluator = createEvalMetricEvaluator(projectRoot, cacheStore);

  const lifecycle = createEvalLifecycle(
    projectRoot,
    run,
    runWarnings,
    resolveRunSecrets(cases, projectRoot),
  );

  /** Executes one case and retains raw runner evidence alongside its metric evaluations. */
  const executeCase = Effect.fn('executeCase')(function* (
    runId: string,
    resolvedCase: Parameters<EvalCaseRunner<ResolvedEvalCaseInput>['executeCase']>[1],
    signal: AbortSignal,
    context: EvalCaseExecutionContext,
  ) {
    const payload = resolvedCase.payload;

    const hookContext = {
      case_id: payload.case_id,
      test_id: payload.test_id,
      worker_index: context.workerIndex,
    };

    const hookWarnings: ContractWarning[] = [];

    const onWarning = (warning: ContractWarning): void => {
      hookWarnings.push(warning);
    };

    let workerDirectory: string | undefined;
    let outcome: CaseExecution['outcome'] | 'infrastructure_error' = 'infrastructure_error';

    // Values bound to this case's agent, turn writer and metrics so far. Model providers must not get them.
    const boundSecrets = new Set<string>();

    const invokeAgent: typeof agentInvocation.invoke = (request, options) =>
      Effect.tap(agentInvocation.invoke(request, options), (invoked) =>
        Effect.sync(() => {
          for (const secret of invoked.boundSecrets) boundSecrets.add(secret);
        }),
      );

    /** One agent call and all attached metrics share the same effective case. */
    const runTurn = Effect.fn('runTurn')(function* (
      payload: ResolvedEvalCaseInput,
      story?: AgentRequest['story'],
      inheritedSecrets: readonly string[] = [],
    ) {
      let request: AgentRequest = {
        protocol: AGENT_PROTOCOL,
        run_id: runId,
        case_id: payload.case_id,
        input: payload.case.input,
      };

      if (story !== undefined) request = { ...request, story };

      if (payload.case.params !== undefined) {
        request = { ...request, params: payload.case.params };
      }

      const startedAt = new Date().toISOString();
      const started = performance.now();

      const { invocation, secrets: invocationSecrets } = yield* invokeAgent(request, {
        agent: payload.agent,
        role: 'tested',
        attemptTimeoutMs: payload.attempt_timeout_ms,
        sandboxArtifactSegment:
          story === undefined
            ? String(resolvedCase.configured_index)
            : `${resolvedCase.configured_index}-${story.turn_index}`,
        signal,
        workerDirectory,
      });

      const base = {
        caseDefinition: payload.case,
        caseId: payload.case_id,
        durationMs: performance.now() - started,
        expectedMetrics: payload.metrics.map(({ metric }) => metric.id),
        startedAt,
        suiteName: payload.test_id,
      };

      // Metrics score what the agent returned. Sensitive-name redaction would turn
      // `{ token: "ok" }` into `[REDACTED]`, so only the redacted copy goes to storage.
      const original = yield* caseExecutionFrom(invocation, { ...base, request });

      // Field-name redaction hides these values in structured evidence. Raw excerpts, stderr and
      // metric text quote the original, so they are redacted as secrets everywhere.
      const secrets = [
        ...inheritedSecrets,
        ...invocationSecrets,
        ...sensitiveFieldValues(parseWithSchemaSync(Schema.Json, payload.case)),
      ];

      const redactExecution = (values: readonly string[]) =>
        caseExecutionFrom(redactInvocation(invocation, values), {
          ...base,
          request: redactAgentRequest(request, values),
        }).pipe(
          Effect.map((execution): CaseExecution => {
            const redacted = {
              ...execution,
              diagnostics: {
                ...execution.diagnostics,
                caseDefinition: redactCaseDefinition(payload.case, values),
              },
            };

            if (redacted.diagnostics.sandboxCleanupConfirmed !== false) return redacted;

            return appendLifecycleFailure(
              { execution: redacted, metrics: [] },
              new LocalError('run_failed', 'Vercel sandbox cleanup was not confirmed.'),
            ).execution;
          }),
        );

      let execution = yield* redactExecution(secrets);
      outcome = execution.outcome;

      yield* recoverOrdinary(
        Effect.gen(function* () {
          yield* lifecycle.runCasePhase('after_agent', {
            context: hookContext,
            onWarning,
            directory: workerDirectory,
            outcome: execution.outcome,
            signal,
          });
          yield* context.afterAgent?.(execution) ?? Effect.void;
        }),
        (error) => Effect.fail(new EvalCaseStageError('after_agent', execution, [], error)),
      );

      const {
        metrics,
        corrections,
        metricSecrets,
        secrets: gradingSecrets,
      } = yield* recoverOrdinary(
        metricEvaluator.evaluate({
          boundSecrets: [...boundSecrets],
          environment: context.environment,
          original,
          payload,
          runId,
          secrets,
          signal,
        }),
        (error) => Effect.fail(new EvalCaseStageError('evaluation', execution, [], error)),
      );

      // A correction can quote a metric's own secret, and the next turn writer gets corrections.
      for (const secret of metricSecrets) boundSecrets.add(secret);

      if (story !== undefined && gradingSecrets.some((value) => !secrets.includes(value))) {
        execution = yield* redactExecution(gradingSecrets);
      }

      yield* recoverOrdinary(
        Effect.gen(function* () {
          yield* lifecycle.runCasePhase('after_evaluation', {
            context: hookContext,
            onWarning,
            directory: workerDirectory,
            outcome: execution.outcome,
            signal,
          });
          yield* context.afterEvaluation?.(execution, metrics) ?? Effect.void;
        }),
        (error) =>
          Effect.fail(new EvalCaseStageError('after_evaluation', execution, metrics, error)),
      );

      // Only the in-memory continuation sees the original output. Persist redacted evidence.
      const output =
        original.outcome === 'completed' && !isAgentErrorResponse(original.response)
          ? original.response.output
          : undefined;

      return { execution, metrics, output, secrets: gradingSecrets, corrections };
    });

    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const primary = yield* Effect.exit(
          restore(
            Effect.gen(function* () {
              workerDirectory = yield* lifecycle.prepareCase(hookContext);
              yield* recoverOrdinary(
                lifecycle.runCasePhase('before_case', {
                  context: hookContext,
                  onWarning,
                  directory: workerDirectory,
                  signal,
                }),
                (error): Effect.Effect<never, Error> =>
                  payload.case.story === undefined
                    ? Effect.fail(error)
                    : failUnstartedStory({ projectRoot, runId, payload, signal }, error),
              );

              if (payload.case.story === undefined) {
                const { execution, metrics } = yield* runTurn(payload);

                return { execution, metrics };
              }

              const story = yield* executeStory({
                projectRoot,
                runId,
                payload,
                turns: run.snapshot.first_turn_only ? [] : payload.case.story.turns,
                signal,
                writerSecrets: yield* resolveBoundSecrets(payload.turnWriter, projectRoot),
                runTurn,
                writeTurn: (turnId, index, input, secrets) => {
                  const writer = payload.turnWriter;

                  // Resolution checks this before any cases are admitted.
                  if (writer === undefined)
                    return Effect.die(new Error('Generated turn has no resolved writer.'));

                  return generateTurn(invokeAgent, {
                    writer,
                    request: { run_id: runId, case_id: payload.case_id },
                    turnId,
                    input,
                    boundSecrets: [...boundSecrets],
                    timeoutMs: payload.attempt_timeout_ms,
                    signal,
                    secrets,
                    sandboxArtifactSegment: `${resolvedCase.configured_index}-writer-${index}`,
                    workerDirectory,
                  });
                },
              });

              outcome = story.execution.outcome;

              return story;
            }),
          ),
        );

        const released = yield* Effect.exit(
          lifecycle.runCasePhase('after_case', {
            context: hookContext,
            onWarning,
            directory: workerDirectory,
            outcome,
          }),
        );

        if (Exit.isSuccess(primary) && Exit.isFailure(released)) {
          const reason = released.cause.reasons[0];

          if (
            released.cause.reasons.length === 1 &&
            reason !== undefined &&
            Cause.isFailReason(reason)
          )
            return appendLifecycleFailure(primary.value, reason.error);
        }

        const result = yield* finishWithRelease(primary, [released]);

        if (hookWarnings.length > 0)
          result.execution.warnings = [...result.execution.warnings, ...hookWarnings];

        return result;
      }),
    );
  });

  /** Observes session and hook cleanup even when one fails. */
  const cleanup = Effect.fn('cleanupEvalRunner')(function* () {
    const agents = yield* Effect.exit(agentInvocation.cleanup());
    const hooks = yield* Effect.exit(lifecycle.assertCleanup());

    return yield* finishWithRelease(agents, [hooks]);
  }, Effect.uninterruptible);

  return {
    afterRun: (_runId, status, summary) => lifecycle.afterRun(status, summary),
    beforeRun: (_runId, signal) => lifecycle.beforeRun(signal),
    cleanup,
    executeCase,
  };
});

export { createEvalCaseRunner };
