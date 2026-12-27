import * as Effect from 'effect/Effect';
import * as Struct from 'effect/Struct';
import {
  isString,
  type AgentRequest,
  type JsonValue,
  type StoryCorrection,
  type TestCase,
  type TurnWriterInput,
} from '@attest/contracts';
import { contentHash, type StoredMetricEvaluation, type StoredStoryTurn } from '@attest/core';
import { EvalCaseStageError, type EvalCaseRunnerResult } from '@attest/runtime';

import { redactCaseDefinition } from '../agent/adapter/evidence-redaction.js';
import { recoverOrdinary } from '../agent/adapter/lifecycle-cause.js';
import { recordStoryTurn } from './eval-story-evidence.js';
import type { ResolvedEvalCaseInput } from './eval-resolver.js';
import type { WriterResult } from './eval-turn-writer.js';

type Story = NonNullable<AgentRequest['story']>;

type TurnResult = EvalCaseRunnerResult & {
  output?: JsonValue;
  secrets: readonly string[];
  corrections: readonly StoryCorrection[];
};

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
  writeTurn: (
    turnId: string,
    index: number,
    input: TurnWriterInput,
    secrets: readonly string[],
  ) => Effect.Effect<WriterResult, Error>;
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

/** Applies corrections to an authored string, keeping structured authored input intact. */
const authoredInput = (input: JsonValue, corrections: readonly StoryCorrection[]) =>
  isString(input) && corrections.length
    ? [
        input,
        '',
        'Corrections from the previous turn:',
        ...corrections.map(({ instruction }) => `- ${instruction}`),
      ].join('\n')
    : input;

/** Resolves one turn's input before its agent call. Only generated turns invoke the writer. */
const resolveTurnInput = Effect.fn('resolveTurnInput')(function* ({
  first,
  followup,
  story,
  corrections,
  writeTurn,
  secrets,
}: {
  first: TestCase;
  followup: NonNullable<TestCase['story']>['turns'][number] | undefined;
  story: Story;
  corrections: readonly StoryCorrection[];
  writeTurn: ExecuteStoryOptions['writeTurn'];
  secrets: readonly string[];
}) {
  if (followup === undefined) {
    return {
      status: 'ready' as const,
      generated: undefined,
      current: first,
      metadata: story,
      definition: redactCaseDefinition(first, secrets),
    };
  }

  const withoutExpected = Struct.omit(first, ['expected']);

  const base =
    followup.expected === undefined
      ? withoutExpected
      : { ...withoutExpected, expected: followup.expected };

  if ('input' in followup) {
    return {
      status: 'ready' as const,
      definition: redactCaseDefinition(base, secrets),
      generated: undefined,
      current: { ...base, input: authoredInput(followup.input, corrections) },
      metadata: isString(followup.input) ? story : { ...story, corrections },
    };
  }

  const generated = yield* writeTurn(
    story.turn_id,
    story.turn_index,
    { instructions: followup.generate, history: story.history, corrections },
    secrets,
  );

  const definition = redactCaseDefinition(base, generated.secrets);

  if ('error' in generated) return { status: 'writer_failed' as const, generated, definition };

  return {
    status: 'ready' as const,
    generated,
    current: { ...base, input: generated.output },
    metadata: story,
    definition,
  };
});

/** Records a writer failure without fabricating a request for the tested agent. */
const failedWriterTurn = (
  payload: ResolvedEvalCaseInput,
  resolved: Extract<
    Effect.Success<ReturnType<typeof resolveTurnInput>>,
    { status: 'writer_failed' }
  >,
  startedAt: string,
  durationMs: number,
): TurnResult => {
  const { definition, generated } = resolved;
  const { error, evidence, secrets } = generated;
  const outcome =
    error.code === 'timeout' || error.code === 'cancelled' ? error.code : 'invocation_error';

  return {
    execution: {
      caseId: payload.case_id,
      suiteName: payload.test_id,
      caseDefinition: payload.case,
      request: null,
      outcome,
      invocationError: error,
      ...evidence,
      diagnostics: { ...evidence.diagnostics, caseDefinition: definition },
      warnings: [...generated.warnings],
      expectedMetrics: [],
      startedAt,
      durationMs,
    },
    metrics: [],
    corrections: [],
    secrets,
  };
};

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
                  [
                    ...metrics,
                    ...error.metrics.map((metric) => ({
                      ...metric,
                      metricName: `${turnIndex}:${metric.metricName}`,
                    })),
                  ],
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
    metrics.push(
      ...result.metrics.map((metric) => ({
        ...('corrections' in metric ? Struct.omit(metric, ['corrections']) : metric),
        metricName: name(metric.metricName),
      })),
    );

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
