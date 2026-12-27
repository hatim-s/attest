import { valueFromExit } from '../../internal/effect-exit.js';
import * as Effect from 'effect/Effect';
import { mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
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
} from '@attest/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import { contentHash, hashCanonicalJsonLines } from '@attest/core';

import { loadProject } from '../project-loader/index.js';
import { readProjectSource } from '../project-loader/source-loader.js';
import { ProjectLoadError } from '../project-errors.js';

const temporaryDirectories: string[] = [];

const agent: AgentResource = {
  schema: AGENT_RESOURCE_SCHEMA_ID,
  id: 'support',
  name: 'Support',
  transport: {
    kind: 'native_cli',
    lifecycle: 'per_case',
    argv: ['node', './src/agent.mjs'],
  },
};

const metric: MetricResource = {
  schema: METRIC_RESOURCE_SCHEMA_ID,
  id: 'correct',
  name: 'Correct',
  definition: {
    kind: 'assertion',
    assertions: [{ contains: { path: '$.output', value: 'expected' } }],
  },
};

const testCase: TestCase = {
  id: 'refund-basic',
  input: { question: 'How do refunds work?' },
  expected: 'expected',
};

const dataset: DatasetResource = {
  schema: DATASET_SCHEMA_ID,
  case_schema: CASE_SCHEMA_ID,
  id: 'refunds',
  name: 'Refunds',
  case_count: 1,
};

const test: TestResource = {
  schema: TEST_RESOURCE_SCHEMA_ID,
  id: 'refund',
  name: 'Refund',
  agent_id: agent.id,
  cases: [],
  datasets: [{ dataset_id: dataset.id }],
  metrics: [{ metric_id: metric.id }],
};

/** Creates and tracks an isolated project root for loader integration tests. */
const createTemporaryDirectory = async (): Promise<string> => {
  const directory = await mkdtemp(join(tmpdir(), 'attest-project-loader-'));
  temporaryDirectories.push(directory);

  return directory;
};

/** Writes one file after creating its canonical project directory. */
const writeProjectFile = async (root: string, path: string, contents: string): Promise<void> => {
  const destination = join(root, path);
  await mkdir(dirname(destination), { recursive: true });
  await writeFile(destination, contents);
};

/** Writes a complete valid project and returns its generated manifest. */
const writeValidProject = async (
  root: string,
  formatting: 'compact' | 'pretty' = 'compact',
): Promise<ProjectManifest> => {
  const render = (
    value: AgentResource | TestResource | DatasetResource | MetricResource | ProjectManifest,
  ): string =>
    formatting === 'pretty' ? JSON.stringify(value, undefined, 2) : JSON.stringify(value);

  const dataRecords = [testCase];
  await writeProjectFile(root, 'attest/agents/support.json', render(agent));
  await writeProjectFile(root, 'attest/tests/refund.json', render(test));
  await writeProjectFile(root, 'attest/datasets/refunds.meta.json', render(dataset));
  await writeProjectFile(
    root,
    'attest/datasets/refunds.jsonl',
    formatting === 'pretty' ? `  ${JSON.stringify(testCase)}  \r\n\r\n` : JSON.stringify(testCase),
  );
  await writeProjectFile(root, 'attest/metrics/correct.json', render(metric));

  const manifest: ProjectManifest = {
    schema: PROJECT_SCHEMA_ID,
    project_id: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
    name: 'support',
    resources: {
      agents: [
        {
          id: agent.id,
          schema: AGENT_RESOURCE_SCHEMA_ID,
          path: 'attest/agents/support.json',
          content_hash: contentHash(agent),
        },
      ],
      tests: [
        {
          id: test.id,
          schema: TEST_RESOURCE_SCHEMA_ID,
          path: 'attest/tests/refund.json',
          content_hash: contentHash(test),
        },
      ],
      datasets: [
        {
          id: dataset.id,
          schema: DATASET_SCHEMA_ID,
          data_path: 'attest/datasets/refunds.jsonl',
          data_content_hash: hashCanonicalJsonLines(dataRecords),
          metadata_path: 'attest/datasets/refunds.meta.json',
          metadata_content_hash: contentHash(dataset),
        },
      ],
      metrics: [
        {
          id: metric.id,
          schema: METRIC_RESOURCE_SCHEMA_ID,
          path: 'attest/metrics/correct.json',
          content_hash: contentHash(metric),
        },
      ],
    },
  };

  await writeProjectFile(root, 'attest.project.json', render(manifest));

  return manifest;
};

/** Captures the typed aggregate error produced by a failing project load. */
const captureProjectFailure = async <T>(operation: () => Promise<T>): Promise<ProjectLoadError> => {
  try {
    await operation();
  } catch (error: unknown) {
    if (error instanceof ProjectLoadError) {
      return error;
    }

    throw error;
  }

  throw new Error('Expected project loading to fail.');
};

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })),
  );
});

describe('loadProject', () => {
  it('loads JSONL datasets and keeps project hashes stable across paths and formatting', async () => {
    const compactRoot = await createTemporaryDirectory();
    const prettyRoot = await createTemporaryDirectory();
    await writeValidProject(compactRoot);
    await writeValidProject(prettyRoot, 'pretty');
    const nested = join(compactRoot, 'src', 'nested');
    await mkdir(nested, { recursive: true });

    const compact = await Effect.runPromiseExit(loadProject({ workingDirectory: nested })).then(
      (exit) => valueFromExit(exit),
    );

    const pretty = await Effect.runPromiseExit(loadProject({ project: prettyRoot })).then((exit) =>
      valueFromExit(exit),
    );

    expect(compact.datasets[0]?.cases).toEqual([testCase]);
    expect(compact.contentHashes.datasets.refunds).toEqual({
      data: hashCanonicalJsonLines([testCase]),
      metadata: contentHash(dataset),
    });
    expect(compact.projectHash).toBe(pretty.projectHash);
    expect(compact.projectHash).toHaveLength(64);
  });

  it('aggregates malformed, missing, duplicate, and reference failures by source', async () => {
    const root = await createTemporaryDirectory();
    let manifest = await writeValidProject(root);

    const invalidTest: TestResource = {
      ...test,
      agent_id: 'missing-agent',
      cases: [testCase, testCase],
      metrics: [
        { metric_id: 'correct' },
        { metric_id: 'correct' },
        { metric_id: 'missing-metric' },
      ],
    };

    await writeProjectFile(root, 'attest/agents/support.json', '{"token":"DO-NOT-LEAK"');
    await writeProjectFile(root, 'attest/tests/refund.json', JSON.stringify(invalidTest));
    await unlink(join(root, 'attest/metrics/correct.json'));
    manifest = {
      ...manifest,
      resources: {
        ...manifest.resources,
        tests: manifest.resources.tests.map((entry, index) =>
          index === 0
            ? { ...manifest.resources.tests[0]!, content_hash: contentHash(invalidTest) }
            : entry,
        ),
      },
    };
    await writeProjectFile(root, 'attest.project.json', JSON.stringify(manifest));

    let failure: unknown;

    try {
      await Effect.runPromiseExit(loadProject({ project: root })).then((exit) =>
        valueFromExit(exit),
      );
    } catch (error: unknown) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(ProjectLoadError);
    expect(failure).toMatchObject({ code: 'project_invalid' });

    if (!(failure instanceof ProjectLoadError))
      throw new Error('Expected project validation failure.');
    const diagnostics = failure.diagnostics;
    expect(diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'json_invalid', source: 'attest/agents/support.json' }),
        expect.objectContaining({ code: 'source_missing', source: 'attest/metrics/correct.json' }),
        expect.objectContaining({ message: 'agent is not defined: missing-agent' }),
        expect.objectContaining({ message: 'duplicate resolved case id: refund-basic' }),
        expect.objectContaining({ message: 'duplicate metric reference: correct' }),
        expect.objectContaining({ message: 'metric is not defined: missing-metric' }),
      ]),
    );
    // The files that could not be read are reported once, not again at every reference to them.
    expect(
      diagnostics.filter(({ message }) => /unloaded|: (support|correct)$/u.test(message)),
    ).toEqual([expect.objectContaining({ message: 'duplicate metric reference: correct' })]);
    expect(failure.message).not.toContain('DO-NOT-LEAK');
  });

  it('rejects a document that does not match the project contract', async () => {
    const root = await createTemporaryDirectory();
    await writeProjectFile(
      root,
      'attest.project.json',
      JSON.stringify({ schema: 'not-attest-project', resources: {} }),
    );

    const failure = await captureProjectFailure(() =>
      Effect.runPromiseExit(loadProject({ project: root })).then((exit) => valueFromExit(exit)),
    );

    expect(failure.code).toBe('project_invalid');
    expect(failure.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'schema_invalid', source: 'attest.project.json' }),
      ]),
    );
  });

  it('rejects manifest traversal before reading outside the project', async () => {
    const root = await createTemporaryDirectory();
    let manifest = await writeValidProject(root);
    manifest = {
      ...manifest,
      resources: {
        ...manifest.resources,
        agents: manifest.resources.agents.map((entry, index) =>
          index === 0 ? { ...manifest.resources.agents[0]!, path: '../outside.json' } : entry,
        ),
      },
    };
    await writeProjectFile(root, 'attest.project.json', JSON.stringify(manifest));

    const failure = await captureProjectFailure(() =>
      Effect.runPromiseExit(loadProject({ project: root })).then((exit) => valueFromExit(exit)),
    );

    expect(failure.code).toBe('project_invalid');
    expect(failure.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: 'attest.project.json', code: 'schema_invalid' }),
      ]),
    );
  });

  it('rejects canonical resource symlinks that escape the project root', async () => {
    const root = await createTemporaryDirectory();
    const outside = await createTemporaryDirectory();
    await writeValidProject(root);
    const agentPath = join(root, 'attest/agents/support.json');
    const outsidePath = join(outside, 'agent.json');
    await writeFile(outsidePath, JSON.stringify(agent));
    await unlink(agentPath);
    await symlink(outsidePath, agentPath);

    const failure = await captureProjectFailure(() =>
      Effect.runPromiseExit(loadProject({ project: root })).then((exit) => valueFromExit(exit)),
    );

    expect(failure.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'path_unsafe', source: 'attest/agents/support.json' }),
      ]),
    );
  });

  it('reports malformed and invalid JSONL rows with physical line context', async () => {
    const root = await createTemporaryDirectory();
    const manifest = await writeValidProject(root);
    await writeProjectFile(
      root,
      'attest/datasets/refunds.jsonl',
      `${JSON.stringify(testCase)}\n{"token":"DATASET-SECRET"\n{"id":"INVALID ID","input":"x"}\n`,
    );

    let failure: unknown;

    try {
      await Effect.runPromiseExit(loadProject({ project: root })).then((exit) =>
        valueFromExit(exit),
      );
    } catch (error: unknown) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(ProjectLoadError);

    if (!(failure instanceof ProjectLoadError))
      throw new Error('Expected project validation failure.');
    expect(failure.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'json_invalid',
          path: 'line 2',
          source: 'attest/datasets/refunds.jsonl',
        }),
        expect.objectContaining({
          code: 'schema_invalid',
          path: '/line 3/id',
          source: 'attest/datasets/refunds.jsonl',
        }),
      ]),
    );
    expect(failure.message).not.toContain('DATASET-SECRET');
    expect(manifest.resources.datasets[0]!.data_content_hash).toHaveLength(64);
  });

  it('rejects stale canonical content hashes', async () => {
    const root = await createTemporaryDirectory();
    await writeValidProject(root);
    await writeProjectFile(
      root,
      'attest/metrics/correct.json',
      JSON.stringify({ ...metric, name: 'Changed' }),
    );

    const failure = await captureProjectFailure(() =>
      Effect.runPromiseExit(loadProject({ project: root })).then((exit) => valueFromExit(exit)),
    );

    expect(failure.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'content_hash_mismatch',
          source: 'attest/metrics/correct.json',
        }),
      ]),
    );
  });
});

it('reports an authored directory as a non-file source', async () => {
  const root = await realpath(await createTemporaryDirectory());
  await mkdir(join(root, 'authored.json'));

  const result = valueFromExit(
    await Effect.runPromiseExit(readProjectSource(root, 'authored.json')),
  );

  expect(result).toEqual({
    diagnostics: [
      {
        code: 'source_unreadable',
        message: 'authored path is not a regular file',
        source: 'authored.json',
      },
    ],
  });
});
