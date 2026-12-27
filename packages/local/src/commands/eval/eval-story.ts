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
import type { StoredMetricEvaluation, StoredStoryTurn } from '@attest/core';
import type { EvalCaseRunnerResult } from '@attest/runtime';

import { redactCaseDefinition } from '../agent/adapter/evidence-redaction.js';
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
  if (followup === undefined) return { generated: undefined, current: first, metadata: story };
  const withoutExpected = Struct.omit(first, ['expected']);

  const base =
    followup.expected === undefined
      ? withoutExpected
      : { ...withoutExpected, expected: followup.expected };

  if ('input' in followup) {
    return {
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

  if ('error' in generated) return { generated, current: undefined, metadata: story };

  return { generated, current: { ...base, input: generated.output }, metadata: story };
});

/** One worker owns the whole story, including generation and durable per-turn evidence. */
const executeStory = Effect.fn('executeStory')(function* ({
  projectRoot,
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
  let lastRequest: AgentRequest | undefined;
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

    const { generated, current, metadata } = yield* resolveTurnInput({
      first,
      followup,
      story,
      corrections,
      writeTurn,
      secrets,
    });

    if (generated) secrets = generated.secrets;
    const turnMetrics = payload.storyMetrics?.[turnIndex - 1] ?? payload.metrics;
    let result: TurnResult;

    if (current === undefined) {
      if (lastRequest === undefined)
        return yield* Effect.die(new Error('Writer ran before the first turn.'));

      result = {
        execution: {
          caseId: payload.case_id,
          suiteName: payload.test_id,
          caseDefinition: first,
          request: lastRequest,
          outcome: 'invocation_error',
          invocationError: generated.error,
          ...generated.evidence,
          diagnostics: {
            ...generated.evidence.diagnostics,
            caseDefinition: redactCaseDefinition(Struct.omit(first, ['expected']), secrets),
          },
          warnings: [],
          expectedMetrics: [],
          startedAt: turnStartedAt,
          durationMs: performance.now() - turnStarted,
        },
        metrics: [],
        corrections: [],
        secrets,
      };
    } else {
      result = yield* runTurn(
        { ...payload, case: current, metrics: turnMetrics },
        metadata,
        secrets,
      );
    }

    const { execution, output } = result;

    const evidence = yield* recordStoryTurn(
      projectRoot,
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
    lastRequest = execution.request;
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
      current === undefined ||
      output === undefined ||
      evidence.verdict === 'error'
    ) {
      return {
        execution: {
          ...execution,
          startedAt,
          durationMs: performance.now() - started,
          expectedMetrics,
          diagnostics: { ...execution.diagnostics, storyTurns },
        },
        metrics,
      };
    }

    transcript.push({ turn_id: turnId, input: current.input, output });
    corrections = storyCorrections(result.corrections);
    secrets = result.secrets;
  }
});

export { executeStory };
