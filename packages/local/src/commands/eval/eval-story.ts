import * as Effect from 'effect/Effect';
import * as Struct from 'effect/Struct';
import { type JsonValue, type StoryCorrection, type TestCase } from '@attest/contracts';
import { contentHash, type StoredMetricEvaluation, type StoredStoryTurn } from '@attest/core';
import { EvalCaseStageError, type EvalCaseRunnerResult } from '@attest/runtime';

import { recoverOrdinary } from '../agent/adapter/lifecycle-cause.js';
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
  /** Values bound to the turn writer. Turns recorded before it first runs must hide them too. */
  writerSecrets: readonly string[];
  runTurn: (
    current: ResolvedEvalCaseInput,
    story: Story,
    secrets: readonly string[],
  ) => Effect.Effect<TurnResult, Error>;
  writeTurn: WriteStoryTurn;
};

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

/** One worker owns the whole story, including generation and durable per-turn evidence. */
const executeStory = Effect.fn('executeStory')(function* ({
  projectRoot,
  runId,
  payload,
  turns,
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
    const turnId = followup?.id ?? 'first';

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

    const result =
      resolved.status === 'writer_failed'
        ? failedWriterTurn(payload, resolved, turnStartedAt, performance.now() - turnStarted)
        : yield* recoverOrdinary(
            runTurn(
              { ...payload, case: resolved.current, metrics: turnMetrics },
              resolved.metadata,
              secrets,
            ),
            (error) => {
              if (!(error instanceof EvalCaseStageError)) return Effect.fail(error);

              const execution = {
                ...error.execution,
                startedAt,
                durationMs: performance.now() - started,
                effectiveInputHash: contentHash(inputs),
                expectedMetrics: [
                  ...expectedMetrics,
                  ...error.execution.expectedMetrics.map((id) => `${turnIndex}:${id}`),
                ],
                diagnostics: { ...error.execution.diagnostics, storyTurns },
              };

              return Effect.fail(
                new EvalCaseStageError(
                  error.stage,
                  execution,
                  [...metrics, ...error.metrics.map((metric) => qualifyMetric(metric, turnIndex))],
                  error.cause,
                ),
              );
            },
          );

    const { output } = result;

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
      return {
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
    }

    transcript.push({ turn_id: turnId, input: resolved.current.input, output });
    corrections = storyCorrections(result.corrections);
    secrets = result.secrets;
  }
});

export { executeStory };
