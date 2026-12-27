import * as Effect from 'effect/Effect';
import * as Struct from 'effect/Struct';
import {
  isString,
  type AgentRequest,
  type JsonValue,
  type StoryCorrection,
  type TestCase,
  type TurnWriterInput,
} from '@tasdiq/contracts';
import type { EvalCaseRunnerResult } from '@tasdiq/runtime';

import { redactCaseDefinition } from '../agent/adapter/evidence-redaction.js';
import type { ResolvedEvalCaseInput } from './eval-resolver.js';
import type { WriterResult } from './eval-turn-writer.js';

type Story = NonNullable<AgentRequest['story']>;

type TurnResult = EvalCaseRunnerResult & {
  output?: JsonValue;
  secrets: readonly string[];
  corrections: readonly StoryCorrection[];
};

type WriteStoryTurn = (
  turnId: string,
  index: number,
  input: TurnWriterInput,
  secrets: readonly string[],
) => Effect.Effect<WriterResult, Error>;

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
  writeTurn: WriteStoryTurn;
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

export { failedWriterTurn, resolveTurnInput, type Story, type TurnResult, type WriteStoryTurn };
