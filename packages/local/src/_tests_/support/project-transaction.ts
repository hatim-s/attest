import { valueFromExit } from '../../internal/effect-exit.js';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import { mkdir, rename, writeFile } from 'node:fs/promises';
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
  type TestCase,
  type TestResource,
} from '@tasdiq/contracts';

import { contentHash, hashCanonicalJsonLines } from '@tasdiq/core';

import {
  writeTransactionJournal,
  type PreparedTransaction,
} from '../../project/transaction/transaction-journal.js';

import { withProjectLock, type ProjectLockHandle } from '../../project/transaction/project-lock.js';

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

/** Writes one complete valid project used by transaction integration tests. */
const writeFixtureProject = async (root: string): Promise<void> => {
  const files = new Map<string, string>([
    ['tasdiq/agents/support.json', JSON.stringify(fixtureAgent, undefined, 2)],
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
          id: fixtureAgent.id,
          schema: fixtureAgent.schema,
          path: 'tasdiq/agents/support.json',
          content_hash: contentHash(fixtureAgent),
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
          data_content_hash: hashCanonicalJsonLines([fixtureCase]),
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

/**
 * Leaves the files of a process killed after publishing the first journal entry: the journal
 * says publishing and only that entry's staged file has been renamed into place.
 */
const interruptAfterFirstPublish = async (
  root: string,
  prepared: PreparedTransaction,
): Promise<void> => {
  const [first] = prepared.journal.entries;

  if (first?.type !== 'write') throw new Error('Expected a staged write first.');
  prepared.journal = { ...prepared.journal, status: 'publishing' };
  await Effect.runPromiseExit(writeTransactionJournal(prepared)).then((exit) =>
    valueFromExit(exit),
  );
  await rename(join(prepared.directory, first.staged_path), join(root, first.path));
};

/** Keeps the production lock scope open until a test has observed the held generation. */
const holdProjectLock = async (root: string) => {
  let publish: (lock: ProjectLockHandle) => void = () => {};

  const acquired = new Promise<ProjectLockHandle>((resolve) => {
    publish = resolve;
  });

  const released = Deferred.makeUnsafe<void>();

  const completion = Effect.runPromiseExit(
    withProjectLock(root, (lock) =>
      Effect.sync(() => {
        publish(lock);
      }).pipe(Effect.andThen(Deferred.await(released))),
    ),
  ).then(valueFromExit);

  const lock = await Promise.race([
    acquired,
    completion.then(() => {
      throw new Error('The project lock closed before the test could observe it.');
    }),
  ]);

  return {
    ...lock,
    release: async () => {
      Deferred.doneUnsafe(released, Effect.void);
      await completion;
    },
  };
};

export { holdProjectLock, interruptAfterFirstPublish, writeFixtureProject };
