import * as Effect from 'effect/Effect';
import * as Struct from 'effect/Struct';
import {
  AGENT_PROTOCOL,
  isJsonObject,
  isString,
  parseWithSchema,
  storyCorrectionSchema,
  type AgentRequest,
  type InvocationDiagnostics,
  type JsonValue,
  type StoryCorrection,
  type TestCase,
  type TurnWriterInput,
} from '@attest/contracts';
import type { StoredMetricEvaluation, StoredStoryTurn } from '@attest/core';
import type { EvalCaseRunnerResult } from '@attest/runtime';

import { redactAgentRequest } from '../agent/adapter/evidence-redaction.js';
import { recordStoryTurn } from './eval-story-evidence.js';
import type { ResolvedEvalCaseInput } from './eval-resolver.js';
import type { WriterResult } from './eval-turn-writer.js';

type Story = NonNullable<AgentRequest['story']>;

type TurnResult = EvalCaseRunnerResult & { output?: JsonValue; secrets: readonly string[] };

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
const storyCorrections = (metrics: readonly StoredMetricEvaluation[]): StoryCorrection[] => {
  const corrections = new Map<string, StoryCorrection>();

  for (const { status, details } of metrics) {
    if (status !== 'evaluated' || !isJsonObject(details) || !Array.isArray(details.storyFeedback))
      continue;

    for (const item of details.storyFeedback) {
      const parsed = parseWithSchema(storyCorrectionSchema, item);

      if (parsed.ok && !corrections.has(parsed.value.id))
        corrections.set(parsed.value.id, {
          id: parsed.value.id,
          instruction: parsed.value.instruction.trim(),
        });
    }
  }

  return [...corrections.values()];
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
  runId,
  payload,
  turns,
  writerSecrets,
  runTurn,
  writeTurn,
}: ExecuteStoryOptions): Effect.fn.Return<EvalCaseRunnerResult, Error> {
  const receipts: NonNullable<InvocationDiagnostics['storyTurns']>[number][] = [];
  const storyEvidence: StoredStoryTurn[] = [];
  const transcript: Story['turns'][number][] = [];
  const metrics: StoredMetricEvaluation[] = [];
  const expectedMetrics: string[] = [];
  const first = Struct.omit(payload.case, ['story']);
  const started = performance.now();
  const startedAt = new Date().toISOString();
  let corrections: StoryCorrection[] = [];
  let secrets = writerSecrets;

  for (let turnIndex = 0; ; turnIndex++) {
    const followup = turns[turnIndex - 1];
    const turnId = followup?.id ?? 'first';
    const story: Story = { turn_id: turnId, turn_index: turnIndex, turns: [...transcript] };
    const turnStartedAt = new Date().toISOString();
    const turnStarted = performance.now();

    const generated =
      followup && 'generate' in followup
        ? yield* writeTurn(
            turnId,
            turnIndex,
            { instructions: followup.generate, turns: story.turns, corrections },
            secrets,
          )
        : undefined;

    if (generated) secrets = generated.secrets;
    const turnMetrics = payload.storyMetrics?.[turnIndex - 1] ?? payload.metrics;
    let result: TurnResult;
    let effectiveInput: JsonValue;

    if (generated && 'error' in generated) {
      effectiveInput = null;
      result = {
        execution: {
          caseId: payload.case_id,
          suiteName: payload.test_id,
          caseDefinition: first,
          request: redactAgentRequest(
            {
              protocol: AGENT_PROTOCOL,
              run_id: runId,
              case_id: payload.case_id,
              story,
              input: null,
            },
            secrets,
          ),
          outcome: 'invocation_error',
          invocationError: generated.error,
          ...generated.evidence,
          warnings: [],
          expectedMetrics: [],
          startedAt: turnStartedAt,
          durationMs: performance.now() - turnStarted,
        },
        metrics: [],
        secrets,
      };
    } else {
      const authored = followup && 'input' in followup;
      effectiveInput = generated
        ? generated.output
        : authored
          ? authoredInput(followup.input, corrections)
          : first.input;

      const metadata =
        authored && !isString(followup.input) && corrections.length
          ? { ...story, corrections }
          : story;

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

    const { receipt, evidence } = yield* recordStoryTurn(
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
      generated?.generated,
    );

    receipts.push(receipt);
    storyEvidence.push(evidence);
    const name = (id: string) => `${turnIndex}:${id}`;
    expectedMetrics.push(...execution.expectedMetrics.map(name));
    metrics.push(
      ...result.metrics.map((metric) => ({ ...metric, metricName: name(metric.metricName) })),
    );

    if (turnIndex === turns.length || output === undefined || receipt.verdict === 'error') {
      return {
        execution: {
          ...execution,
          startedAt,
          durationMs: performance.now() - started,
          expectedMetrics,
          diagnostics: { ...execution.diagnostics, storyTurns: receipts, storyEvidence },
        },
        metrics,
      };
    }

    transcript.push({ turn_id: turnId, input: effectiveInput, output });
    corrections = storyCorrections(result.metrics);
    secrets = result.secrets;
  }
});

export { executeStory };
