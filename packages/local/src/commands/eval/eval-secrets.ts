import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import {
  parseWithSchemaSync,
  type AgentResource,
  type MetricResource,
  type TestCase,
} from '@attest/contracts';

import { readAgentSecrets, readMetricSecrets } from '../agent/adapter/bound-secrets.js';
import { sensitiveFieldValues } from '../agent/adapter/evidence-redaction.js';
import { providerCredentials } from '../agent/adapter/provider-credentials.js';
import type { ResolvedEvalCaseInput } from './eval-resolver.js';

type RunCase = Pick<ResolvedEvalCaseInput, 'agent' | 'metrics' | 'storyMetrics' | 'turnWriter'>;

/** Reads the values a run must hide everywhere it stores, prints or sends evidence. */
type RunSecrets = Effect.Effect<readonly string[]>;

/**
 * Covers every value that the agents, turn writers and metrics of a run are bound to, and the keys of
 * the model providers. An agent or a hook gets only its own values, but it can open the secret file of
 * another one and print it. Each use reads the values again, because a hook can write a secret file
 * during the run. Nothing is started.
 */
const createRunSecrets = (cases: readonly RunCase[], projectRoot: string): RunSecrets => {
  const agents = new Map<string, AgentResource>();
  const metrics = new Map<string, MetricResource>();

  for (const { agent, metrics: grading, storyMetrics = [], turnWriter } of cases) {
    agents.set(agent.id, agent);

    if (turnWriter !== undefined && 'agent' in turnWriter)
      agents.set(turnWriter.agent.id, turnWriter.agent);

    for (const { metric } of [...grading, ...storyMetrics.flat()]) metrics.set(metric.id, metric);
  }

  return Effect.all([
    ...[...agents.values()].map((agent) => readAgentSecrets(agent, projectRoot)),
    ...[...metrics.values()].map((metric) => readMetricSecrets(metric, projectRoot)),
  ]).pipe(Effect.map((secrets) => [...secrets.flat(), ...providerCredentials()]));
};

/** Lists the values of a case that redaction hides for their field name, such as `{ token }`. */
const caseFieldSecrets = (testCase: TestCase): string[] =>
  sensitiveFieldValues(parseWithSchemaSync(Schema.Json, testCase));

export { caseFieldSecrets, createRunSecrets, type RunSecrets };
