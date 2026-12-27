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

    const generated =
      followup && 'generate' in followup
        ? yield* writeTurn(
            turnId,
            turnIndex,
            { instructions: followup.generate, history: story.history, corrections },
            secrets,
          )
        : undefined;

    if (generated) secrets = generated.secrets;
    const turnMetrics = payload.storyMetrics?.[turnIndex - 1] ?? payload.metrics;
    let result: TurnResult;
    let effectiveInput: JsonValue;

    if (generated && 'error' in generated) {
      if (lastRequest === undefined)
        return yield* Effect.die(new Error('Writer ran before the first turn.'));
      effectiveInput = null;
      result = {
        execution: {
          caseId: payload.case_id,
          suiteName: payload.test_id,
          caseDefinition: first,
          request: lastRequest,
          outcome: 'invocation_error',
          invocationError: generated.error,
          ...generated.evidence,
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
      const authored = followup && 'input' in followup;
      effectiveInput = generated
        ? generated.output
        : authored
          ? authoredInput(followup.input, corrections)
          : first.input;

      const metadata = authored && corrections.length ? { ...story, corrections } : story;

      let current: TestCase = { ...first, input: effectiveInput };

      // A follow-up never inherits the first turn's expectation. Absent stays absent, because the
      // case is parsed as strict JSON and an explicit undefined is not JSON.
      if (followup !== undefined) {
        current = Struct.omit(current, ['expected']);

        if (followup.expected !== undefined) current = { ...current, expected: followup.expected };
      }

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
      ...result.metrics.map((metric) => ({ ...metric, metricName: name(metric.metricName) })),
    );

    if (turnIndex === turns.length || output === undefined || evidence.verdict === 'error') {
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

    transcript.push({ turn_id: turnId, input: effectiveInput, output });
    corrections = storyCorrections(result.corrections);
    secrets = result.secrets;
  }
});

export { executeStory };
