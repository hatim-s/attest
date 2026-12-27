import * as Effect from 'effect/Effect';
import type { AgentResource, MetricResource } from '@attest/contracts';

import { resolveHttpSecrets, resolveProcessEnvironment } from '../agent/adapter/metric-secrets.js';
import { resolveNativeAgent } from '../agent/adapter/resolve-native-agent.js';
import type { ResolvedEvalCaseInput } from './eval-resolver.js';

type RunCase = Pick<ResolvedEvalCaseInput, 'agent' | 'metrics' | 'storyMetrics' | 'turnWriter'>;

type Bound = { secrets: readonly string[] };

/** An unresolvable binding yields nothing here. The agent or metric that needs it reports the failure. */
const secretsOrNone = (bound: Effect.Effect<Bound, Error>) =>
  bound.pipe(
    Effect.map(({ secrets }) => secrets),
    Effect.orElseSucceed((): readonly string[] => []),
  );

/** Reads the values bound to one metric. Only commands and HTTP graders can have any. */
const metricSecrets = ({ definition }: MetricResource, projectRoot: string) => {
  switch (definition.kind) {
    case 'exec':
      return secretsOrNone(resolveProcessEnvironment(definition.env, projectRoot));
    case 'http':
      return secretsOrNone(resolveHttpSecrets(definition.request, projectRoot));
    case 'assertion':
    case 'judge':
      return Effect.succeed<readonly string[]>([]);
  }
};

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
    ...[...agents.values()].map((agent) => secretsOrNone(resolveNativeAgent(agent, projectRoot))),
    ...[...metrics.values()].map((metric) => metricSecrets(metric, projectRoot)),
  ]);

  return secrets.flat();
});

export { resolveRunSecrets };
