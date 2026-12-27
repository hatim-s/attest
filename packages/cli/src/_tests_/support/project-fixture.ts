import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import {
  AGENT_RESOURCE_SCHEMA_ID,
  CASE_SCHEMA_ID,
  DATASET_SCHEMA_ID,
  METRIC_RESOURCE_SCHEMA_ID,
  PROJECT_SCHEMA_ID,
  TEST_RESOURCE_SCHEMA_ID,
  type AgentResource,
  type DatasetResource,
  type MetricResource,
  type ProjectManifest,
  type ProjectResources,
  type TestCase,
  type TestResource,
} from '@tasdiq/contracts';
import { contentHash } from '@tasdiq/core';
import type { LoadedProject } from '@tasdiq/local/project';

const REDACTED = '[REDACTED]';

const fixtureAgent: AgentResource = {
  schema: AGENT_RESOURCE_SCHEMA_ID,
  id: 'support',
  name: 'Support',
  transport: {
    kind: 'native_cli',
    lifecycle: 'per_case',
    argv: ['node', './src/agent.mjs'],
  },
};

const fixtureMetric: MetricResource = {
  schema: METRIC_RESOURCE_SCHEMA_ID,
  id: 'correct',
  name: 'Correct',
  definition: {
    kind: 'assertion',
    assertions: [{ contains: { path: '$.output', value: 'expected' } }],
  },
};

const fixtureCase: TestCase = {
  id: 'refund-basic',
  input: { question: 'How do refunds work?' },
  expected: 'expected',
};

const fixtureDataset: DatasetResource = {
  schema: DATASET_SCHEMA_ID,
  case_schema: CASE_SCHEMA_ID,
  id: 'refunds',
  name: 'Refunds',
  case_count: 1,
};

const fixtureTest: TestResource = {
  schema: TEST_RESOURCE_SCHEMA_ID,
  id: 'refund',
  name: 'Refund',
  agent_id: fixtureAgent.id,
  cases: [],
  datasets: [{ dataset_id: fixtureDataset.id }],
  metrics: [{ metric_id: fixtureMetric.id }],
};

/** Writes one complete valid project with an agent, test, dataset, and metric. */
const writeFixtureProject = async (
  root: string,
  transport = fixtureAgent.transport,
): Promise<void> => {
  const agent = { ...fixtureAgent, transport };

  const files = new Map<string, string>([
    ['tasdiq/agents/support.json', JSON.stringify(agent, undefined, 2)],
    ['tasdiq/tests/refund.json', JSON.stringify(fixtureTest, undefined, 2)],
    ['tasdiq/datasets/refunds.meta.json', JSON.stringify(fixtureDataset, undefined, 2)],
    ['tasdiq/datasets/refunds.jsonl', JSON.stringify(fixtureCase)],
    ['tasdiq/metrics/correct.json', JSON.stringify(fixtureMetric, undefined, 2)],
  ]);

  const manifest: ProjectManifest = {
    schema: PROJECT_SCHEMA_ID,
    project_id: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
    name: 'support',
    resources: {
      agents: [
        {
          id: agent.id,
          schema: agent.schema,
          path: 'tasdiq/agents/support.json',
          content_hash: contentHash(agent),
        },
      ],
      tests: [
        {
          id: fixtureTest.id,
          schema: fixtureTest.schema,
          path: 'tasdiq/tests/refund.json',
          content_hash: contentHash(fixtureTest),
        },
      ],
      datasets: [
        {
          id: fixtureDataset.id,
          schema: fixtureDataset.schema,
          data_path: 'tasdiq/datasets/refunds.jsonl',
          // A one-record JSONL hash is that record's canonical content hash.
          data_content_hash: contentHash(fixtureCase),
          metadata_path: 'tasdiq/datasets/refunds.meta.json',
          metadata_content_hash: contentHash(fixtureDataset),
        },
      ],
      metrics: [
        {
          id: fixtureMetric.id,
          schema: fixtureMetric.schema,
          path: 'tasdiq/metrics/correct.json',
          content_hash: contentHash(fixtureMetric),
        },
      ],
    },
  };

  files.set('tasdiq.project.json', JSON.stringify(manifest, undefined, 2));

  for (const [path, contents] of files) {
    const destination = join(root, path);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, `${contents}\n`);
  }
};

/** Copies the authored resources out of a loaded project so a test can edit them. */
const projectResources = (loaded: LoadedProject): ProjectResources =>
  structuredClone({
    agents: loaded.agents,
    datasets: loaded.datasets,
    metrics: loaded.metrics,
    project: loaded.project,
    tests: loaded.tests,
  });

export { REDACTED, fixtureAgent, projectResources, writeFixtureProject };
