import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { parseWithSchemaSync, type AgentResource, type MetricResource } from '@attest/contracts';

import { readAgentSecrets, readMetricSecrets } from '../agent/adapter/bound-secrets.js';
import { sensitiveFieldValues } from '../agent/adapter/evidence-redaction.js';
import { providerCredentials } from '../agent/adapter/provider-credentials.js';
import type { ResolvedEvalCaseInput } from './eval-resolver.js';

type TurnWriter = ResolvedEvalCaseInput['turnWriter'];

type RunCase = Pick<ResolvedEvalCaseInput, 'agent' | 'metrics' | 'storyMetrics' | 'turnWriter'>;

/** Lists the values bound to a turn writer without starting it. */
const resolveWriterSecrets = (writer: TurnWriter, projectRoot: string) => {
  if (writer === undefined) return Effect.succeed<string[]>([]);

  return 'model' in writer
    ? Effect.sync(providerCredentials)
    : readAgentSecrets(writer.agent, projectRoot);
};

/**
 * Lists the values to hide in the record of a case whose agent never started, so it hides what a
 * case that ran hides. Nothing is invoked.
 */
const resolveCaseSecrets = Effect.fn('resolveCaseSecrets')(function* (
  payload: ResolvedEvalCaseInput,
  projectRoot: string,
) {
  return [
    ...(yield* readAgentSecrets(payload.agent, projectRoot)),
    ...(yield* resolveWriterSecrets(payload.turnWriter, projectRoot)),
    ...sensitiveFieldValues(parseWithSchemaSync(Schema.Json, payload.case)),
  ];
});

/**
 * Lists every value the agents, turn writers and metrics of a run are bound to. A run hook gets none
 * of them, but it can load the same secret file and print a value when it fails.
 */
const resolveRunSecrets = Effect.fn('resolveRunSecrets')(function* (
  cases: readonly RunCase[],
  projectRoot: string,
) {
  const agents = new Map<string, AgentResource>();
  const metrics = new Map<string, MetricResource>();

  for (const { agent, metrics: grading, storyMetrics = [], turnWriter } of cases) {
    agents.set(agent.id, agent);

    if (turnWriter !== undefined && 'agent' in turnWriter)
      agents.set(turnWriter.agent.id, turnWriter.agent);

    for (const { metric } of [...grading, ...storyMetrics.flat()]) metrics.set(metric.id, metric);
  }

  const secrets = yield* Effect.all([
    ...[...agents.values()].map((agent) => readAgentSecrets(agent, projectRoot)),
    ...[...metrics.values()].map((metric) => readMetricSecrets(metric, projectRoot)),
  ]);

  return [...secrets.flat(), ...providerCredentials()];
});

export { resolveCaseSecrets, resolveRunSecrets, resolveWriterSecrets };
