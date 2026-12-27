import * as Effect from 'effect/Effect';
import * as Struct from 'effect/Struct';
import {
  AGENT_PROTOCOL,
  isAgentErrorResponse,
  type AgentRequest,
  type JsonValue,
  type StoryCorrection,
  type TestCase,
} from '@attest/contracts';
import { contentHash, type StoredMetricEvaluation, type StoredStoryTurn } from '@attest/core';
import { AgentInvocationError, redactTransportText } from '@attest/executor/invoke';
import { EvalCaseStageError, type CaseExecution, type EvalCaseRunnerResult } from '@attest/runtime';

import { LocalError } from '../../errors/index.js';
import { redactAgentRequest, redactCaseDefinition } from '../agent/adapter/evidence-redaction.js';
import { recoverOrdinary } from '../agent/adapter/lifecycle-cause.js';
import { resolveCaseSecrets } from './eval-case-secrets.js';
import { recordStoryTurn } from './eval-story-evidence.js';
import type { ResolvedEvalCaseInput } from './eval-resolver.js';
import {
  failedWriterTurn,
  resolveTurnInput,
  type Story,
  type TurnResult,
  type WriteStoryTurn,
} from './eval-story-input.js';

type ExecuteStoryOptions = {
  projectRoot: string;
  runId: string;
  payload: ResolvedEvalCaseInput;
  turns: NonNullable<TestCase['story']>['turns'];
  signal: AbortSignal;
  /** Values bound to the turn writer. Turns recorded before it first runs must hide them too. */
  writerSecrets: readonly string[];
  runTurn: (
    current: ResolvedEvalCaseInput,
    story: Story,
    secrets: readonly string[],
  ) => Effect.Effect<TurnResult, Error>;
  writeTurn: WriteStoryTurn;
};

const FIRST_TURN_ID = 'first';

/** Takes the first explicit correction for each id from the immediately preceding grades. */
const storyCorrections = (entries: readonly StoryCorrection[]): StoryCorrection[] => {
  const seen = new Set<string>();

  return entries.filter(({ id }) => {
    if (seen.has(id)) return false;
    seen.add(id);

    return true;
  });
};

/** Qualifies aggregate metric names while keeping corrections on their full turn records. */
const qualifyMetric = (
  metric: StoredMetricEvaluation,
  turnIndex: number,
): StoredMetricEvaluation => ({
  ...('corrections' in metric ? Struct.omit(metric, ['corrections']) : metric),
  metricName: `${turnIndex}:${metric.metricName}`,
});

/** The code a case reports when something other than its agent stopped it. */
const stopCode = (signal: AbortSignal) => (signal.aborted ? 'cancelled' : 'case_runner_failed');

/**
 * Reports a hook that broke a turn, unless the agent had already failed that turn itself. When the
 * metric runner broke, the output still stands and its missing metrics show what did not run.
 */
const hookErrorOf = (
  execution: CaseExecution,
  stopped: EvalCaseStageError | undefined,
  signal: AbortSignal,
) =>
  stopped === undefined ||
  stopped.stage === 'evaluation' ||
  execution.outcome !== 'completed' ||
  isAgentErrorResponse(execution.response)
    ? undefined
    : { code: stopCode(signal), message: stopped.message };

/**
 * Records the first turn of a story whose `before_case` hook failed. The agent never got its input,
 * but the case still has to show it. Always fails, with that evidence, so the hook still fails the case.
 */
const failUnstartedStory = Effect.fn('failUnstartedStory')(function* (
  {
    projectRoot,
    runId,
    payload,
    signal,
  }: Pick<ExecuteStoryOptions, 'projectRoot' | 'runId' | 'payload' | 'signal'>,
  cause: Error,
) {
  const secrets = yield* resolveCaseSecrets(payload, projectRoot);
  const identity = { turn_id: FIRST_TURN_ID, turn_index: 0 };
  const message = redactTransportText(cause.message, secrets);
  const code = stopCode(signal);

  let request: AgentRequest = {
    protocol: AGENT_PROTOCOL,
    run_id: runId,
    case_id: payload.case_id,
    input: payload.case.input,
    story: { ...identity, history: [], corrections: [] },
  };

  if (payload.case.params !== undefined) request = { ...request, params: payload.case.params };

  const execution: CaseExecution = {
    caseId: payload.case_id,
    suiteName: payload.test_id,
    caseDefinition: payload.case,
    request: redactAgentRequest(request, secrets),
    outcome: code === 'cancelled' ? 'cancelled' : 'invocation_error',
    invocationError: new AgentInvocationError(code, message),
    attempts: [],
    diagnostics: { caseDefinition: redactCaseDefinition(payload.case, secrets) },
    warnings: [],
    expectedMetrics: payload.metrics.map(({ metric }) => metric.id),
    startedAt: new Date().toISOString(),
    durationMs: 0,
  };

  const turn = yield* recordStoryTurn(projectRoot, runId, identity, {
    execution,
    metrics: [],
    hookError: { code, message },
  });

  return yield* Effect.fail(
    new EvalCaseStageError(
      'before_case',
      {
        ...execution,
        expectedMetrics: execution.expectedMetrics.map((id) => `0:${id}`),
        diagnostics: { ...execution.diagnostics, storyTurns: [turn] },
      },
      [],
      new LocalError('run_failed', message, { cause }),
    ),
  );
});

/** One worker owns the whole story, including generation and durable per-turn evidence. */
const executeStory = Effect.fn('executeStory')(function* ({
  projectRoot,
  runId,
  payload,
  turns,
  signal,
  writerSecrets,
  runTurn,
  writeTurn,
}: ExecuteStoryOptions): Effect.fn.Return<EvalCaseRunnerResult, Error> {
  const storyTurns: StoredStoryTurn[] = [];
  const transcript: Story['history'][number][] = [];
  const metrics: StoredMetricEvaluation[] = [];
  const expectedMetrics: string[] = [];
  const first = Struct.omit(payload.case, ['story']);
  const started = performance.now();
  const startedAt = new Date().toISOString();
  const inputs: JsonValue[] = [];
  let corrections: StoryCorrection[] = [];
  let secrets = writerSecrets;

  for (let turnIndex = 0; ; turnIndex++) {
    const followup = turns[turnIndex - 1];
    const turnId = followup?.id ?? FIRST_TURN_ID;

    const story: Story = {
      turn_id: turnId,
      turn_index: turnIndex,
      history: [...transcript],
      corrections: [],
    };

    const turnStartedAt = new Date().toISOString();
    const turnStarted = performance.now();

    const resolved = yield* resolveTurnInput({
      first,
      followup,
      story,
      corrections,
      writeTurn,
      secrets,
    });

    const { generated } = resolved;

    if (generated) secrets = generated.secrets;

    const turnMetrics = payload.storyMetrics?.[turnIndex - 1] ?? payload.metrics;

    if (resolved.status === 'ready') inputs.push(resolved.current.input);

    const result: TurnResult & { stopped?: EvalCaseStageError } =
      resolved.status === 'writer_failed'
        ? failedWriterTurn(payload, resolved, turnStartedAt, performance.now() - turnStarted)
        : yield* recoverOrdinary(
            runTurn(
              { ...payload, case: resolved.current, metrics: turnMetrics },
              resolved.metadata,
              secrets,
            ),
            (error) =>
              error instanceof EvalCaseStageError
                ? Effect.succeed({
                    execution: error.execution,
                    metrics: [...error.metrics],
                    secrets,
                    corrections: [],
                    stopped: error,
                  })
                : Effect.fail(error),
          );

    const { output, stopped } = result;

    const execution = {
      ...result.execution,
      warnings: [
        ...result.execution.warnings,
        ...(resolved.status === 'ready' ? (generated?.warnings ?? []) : []),
      ],
    };

    const evidence = yield* recordStoryTurn(
      projectRoot,
      runId,
      { turn_id: turnId, turn_index: turnIndex },
      {
        execution: {
          ...execution,
          startedAt: turnStartedAt,
          durationMs: performance.now() - turnStarted,
        },
        metrics: result.metrics,
        hookError: hookErrorOf(execution, stopped, signal),
      },
      generated,
    );

    storyTurns.push(evidence);
    const name = (id: string) => `${turnIndex}:${id}`;
    expectedMetrics.push(...execution.expectedMetrics.map(name));
    metrics.push(...result.metrics.map((metric) => qualifyMetric(metric, turnIndex)));

    if (
      turnIndex === turns.length ||
      resolved.status === 'writer_failed' ||
      output === undefined ||
      evidence.verdict === 'error'
    ) {
      const story = {
        execution: {
          ...execution,
          startedAt,
          durationMs: performance.now() - started,
          expectedMetrics,
          effectiveInputHash: contentHash(inputs),
          diagnostics: { ...execution.diagnostics, storyTurns },
        },
        metrics,
      };

      if (stopped === undefined) return story;

      return yield* Effect.fail(
        new EvalCaseStageError(stopped.stage, story.execution, metrics, stopped.cause),
      );
    }

    transcript.push({ turn_id: turnId, input: resolved.current.input, output });
    corrections = storyCorrections(result.corrections);
    secrets = result.secrets;
  }
});

export { executeStory, failUnstartedStory };
