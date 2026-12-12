import { writeFile } from 'node:fs/promises';
import * as Effect from 'effect/Effect';
import * as Struct from 'effect/Struct';
import * as Schema from 'effect/Schema';
import {
  isJsonObject,
  parseWithSchema,
  type AgentRequest,
  type InvocationDiagnostics,
  type JsonValue,
  type TestCase,
} from '@attest/contracts';
import type { StoredMetricEvaluation } from '@attest/core';
import {
  classifyCaseVerdict,
  toStoredCaseExecution,
  type EvalCaseRunnerResult,
} from '@attest/runtime';
import { LocalError } from '../../errors/index.js';
import { prepareEvalProjectFile } from './eval-project-path.js';
import type { ResolvedEvalCaseInput } from './eval-resolver.js';

type Turn = NonNullable<InvocationDiagnostics['storyTurns']>[number];

const feedbackSchema = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/\S/u)),
  instruction: Schema.String.check(Schema.isPattern(/\S/u)),
});

/** Only explicit correction instructions from the immediately preceding turn may reach the agent. */
const editPrompt = (input: string, metrics: readonly StoredMetricEvaluation[]): string => {
  const instructions = new Map<string, string>();

  for (const { status, details } of metrics) {
    if (status !== 'evaluated' || !isJsonObject(details) || !Array.isArray(details.storyFeedback))
      continue;

    for (const item of details.storyFeedback) {
      const parsed = parseWithSchema(feedbackSchema, item);

      if (parsed.ok && !instructions.has(parsed.value.id)) {
        instructions.set(parsed.value.id, parsed.value.instruction.trim());
      }
    }
  }

  if (instructions.size === 0) return input;

  return [
    input,
    '',
    'Corrections from the previous turn:',
    ...Array.from(instructions.values(), (instruction) => `- ${instruction}`),
  ].join('\n');
};

/** The next agent invocation can start only after this turn has a durable, exclusive file. */
const recordTurn = Effect.fn('recordTurn')(function* (
  projectRoot: string,
  identity: Pick<Turn, 'turn_id' | 'turn_index'>,
  { execution, metrics }: EvalCaseRunnerResult,
) {
  const path = `.attest/stories/${execution.request.run_id}/${execution.suiteName}/${execution.caseId}/${identity.turn_index}.json`;
  const message = 'Could not store story turn evidence.';

  const file = yield* prepareEvalProjectFile(projectRoot, path, {
    createDirectories: true,
    errorCode: 'output_write_failed',
    message,
  });

  const verdict = classifyCaseVerdict(execution, metrics);
  const evidence = { ...identity, verdict, execution: toStoredCaseExecution(execution), metrics };
  yield* Effect.tryPromise({
    try: () => writeFile(file, JSON.stringify(evidence), { flag: 'wx', mode: 0o600, flush: true }),
    catch: (cause) => new LocalError('output_write_failed', message, { path, cause }),
  });

  return { ...identity, verdict, path };
});

/** One worker owns the whole story. Metric names include the turn so earlier failures survive repairs. */
const executeStory = Effect.fn('executeStory')(function* (
  projectRoot: string,
  payload: ResolvedEvalCaseInput,
  edits: NonNullable<TestCase['story']>['edits'],
  runTurn: (
    current: ResolvedEvalCaseInput,
    metadata: NonNullable<AgentRequest['story']>,
  ) => Effect.Effect<EvalCaseRunnerResult & { output?: JsonValue }, Error>,
): Effect.fn.Return<EvalCaseRunnerResult, Error> {
  const turns: Turn[] = [];
  const metrics: StoredMetricEvaluation[] = [];
  const expectedMetrics: string[] = [];
  const create = Struct.omit(payload.case, ['story']);
  let current = create;
  let metadata: NonNullable<AgentRequest['story']> = { turn_id: 'create', turn_index: 0 };
  const started = performance.now();
  const startedAt = new Date().toISOString();

  while (true) {
    const result = yield* runTurn({ ...payload, case: current }, metadata);
    const { execution, output } = result;
    const { turn_id, turn_index } = metadata;
    const turn = yield* recordTurn(projectRoot, { turn_id, turn_index }, result);
    turns.push(turn);
    const name = (id: string) => `${turn_index}:${id}`;
    expectedMetrics.push(...execution.expectedMetrics.map(name));
    metrics.push(
      ...result.metrics.map((metric) => ({ ...metric, metricName: name(metric.metricName) })),
    );

    const edit = edits[turn_index];

    if (!edit || output === undefined || turn.verdict === 'error') {
      return {
        execution: {
          ...execution,
          startedAt,
          durationMs: performance.now() - started,
          expectedMetrics,
          diagnostics: { ...execution.diagnostics, storyTurns: turns },
        },
        metrics,
      };
    }

    current = { ...create, input: editPrompt(edit.input, result.metrics), expected: edit.expected };
    metadata = { turn_id: edit.id, turn_index: turn_index + 1, previous_output: output };
  }
});

export { executeStory };
