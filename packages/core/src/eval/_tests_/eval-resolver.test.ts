import {
  parseWithSchemaSync,
  AGENT_RESOURCE_SCHEMA_ID,
  COMMAND_REQUEST_SCHEMA_ID,
  evalRunRequestSchema,
  DATASET_SCHEMA_ID,
  METRIC_RESOURCE_SCHEMA_ID,
  PROJECT_SCHEMA_ID,
  TEST_RESOURCE_SCHEMA_ID,
  type AgentResource,
  type EvalRunRequest,
  type MetricResource,
  type ProjectManifest,
  type TestCase,
  type TestResource,
} from '@attest/contracts';
import { describe, expect, it } from 'vitest';

import { contentHash } from '../../internal/canonical-json.js';
import { hashCanonicalJsonLines } from '../canonical-project.js';
import { resolveEvalRun } from '../eval-resolver.js';
import { EvalResolutionError, type ResolutionProject } from '../resolution-project.js';

const PROJECT_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAB';

const BASELINE_RUN_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAA';

const createAgent = (id: string): AgentResource => ({
  schema: AGENT_RESOURCE_SCHEMA_ID,
  id,
  name: `${id} agent`,
  transport: { kind: 'native_cli', lifecycle: 'per_case', argv: ['node', 'agent.mjs'] },
  timeouts: { attempt_ms: 45_000 },
});

const createMetric = (id: string): MetricResource => ({
  schema: METRIC_RESOURCE_SCHEMA_ID,
  id,
  name: `${id} metric`,
  definition: { kind: 'judge', model: 'local/test', rubric: 'Be correct.', threshold: 0.5 },
});

const directCases = (): TestCase[] => [
  {
    id: 'direct-smoke',
    input: { prompt: 'direct smoke' },
    tags: ['smoke', 'api'],
    metric_overrides: [{ metric_id: 'quality', threshold: 0.9 }],
  },
  { id: 'direct-only', input: { prompt: 'direct only' }, tags: ['smoke'] },
];

const datasetCases = (): TestCase[] => [
  { id: 'dataset-smoke', input: { prompt: 'dataset smoke' }, tags: ['smoke', 'api'] },
  { id: 'dataset-api', input: { prompt: 'dataset api' }, tags: ['api'] },
];

const createTest = (id: string, agentId: string, cases: TestCase[]): TestResource => ({
  schema: TEST_RESOURCE_SCHEMA_ID,
  id,
  name: `${id} test`,
  agent_id: agentId,
  cases,
  datasets: id === 'alpha' ? [{ dataset_id: 'shared', tags: ['api'] }] : [],
  metrics: [{ metric_id: 'quality', threshold: 0.7 }],
  defaults: { concurrency: id === 'alpha' ? 2 : 3, timeout_ms: 30_000 },
});

/** Recomputes every manifest/read-model hash after a hostile fixture mutation. */
const refreshHashes = (project: ResolutionProject): ResolutionProject => {
  const agentHashes = Object.fromEntries(
    project.agents.map((agent) => [agent.id, contentHash(agent)]),
  );

  const testHashes = Object.fromEntries(project.tests.map((test) => [test.id, contentHash(test)]));

  const metricHashes = Object.fromEntries(
    project.metrics.map((metric) => [metric.id, contentHash(metric)]),
  );

  const datasetHashes = Object.fromEntries(
    project.datasets.map((dataset) => [
      dataset.metadata.id,
      {
        data: hashCanonicalJsonLines(dataset.cases),
        metadata: contentHash(dataset.metadata),
      },
    ]),
  );

  project = {
    ...project,
    project: {
      ...project.project,
      resources: {
        agents: project.project.resources.agents.map((entry) => ({
          ...entry,
          content_hash: agentHashes[entry.id]!,
        })),
        tests: project.project.resources.tests.map((entry) => ({
          ...entry,
          content_hash: testHashes[entry.id]!,
        })),
        metrics: project.project.resources.metrics.map((entry) => ({
          ...entry,
          content_hash: metricHashes[entry.id]!,
        })),
        datasets: project.project.resources.datasets.map((entry) => ({
          ...entry,
          data_content_hash: datasetHashes[entry.id]!.data,
          metadata_content_hash: datasetHashes[entry.id]!.metadata,
        })),
      },
    },
  };
  project = {
    ...project,
    contentHashes: {
      agents: agentHashes,
      datasets: datasetHashes,
      manifest: contentHash(project.project),
      metrics: metricHashes,
      tests: testHashes,
    },
  };
  project = { ...project, projectHash: contentHash(project.project) };

  return project;
};

/** Builds an in-memory loaded project so resolver tests perform no filesystem I/O. */
const createProject = (): ResolutionProject => {
  const agents = [createAgent('support'), createAgent('secondary')];
  const metrics = [createMetric('quality')];

  const datasets: ResolutionProject['datasets'] = [
    {
      metadata: {
        schema: DATASET_SCHEMA_ID,
        case_schema: 'attest.case',
        id: 'shared',
        name: 'Shared cases',
        case_count: 2,
      },
      cases: datasetCases(),
    },
  ];

  const tests = [
    createTest('alpha', 'support', directCases()),
    createTest('beta', 'secondary', [
      { id: 'beta-case', input: { prompt: 'beta' }, tags: ['smoke', 'api'] },
    ]),
  ];

  const manifest: ProjectManifest = {
    schema: PROJECT_SCHEMA_ID,
    project_id: PROJECT_ID,
    name: 'Resolver fixture',
    defaults: { concurrency: 6, eval_timeout_ms: 120_000 },
    resources: {
      agents: agents.map(({ id }) => ({
        schema: AGENT_RESOURCE_SCHEMA_ID,
        id,
        path: `attest/agents/${id}.json`,
        content_hash: '0'.repeat(64),
      })),
      tests: tests.map(({ id }) => ({
        schema: TEST_RESOURCE_SCHEMA_ID,
        id,
        path: `attest/tests/${id}.json`,
        content_hash: '0'.repeat(64),
      })),
      datasets: datasets.map(({ metadata: { id } }) => ({
        schema: DATASET_SCHEMA_ID,
        id,
        data_path: `attest/datasets/${id}.jsonl`,
        data_content_hash: '0'.repeat(64),
        metadata_path: `attest/datasets/${id}.meta.json`,
        metadata_content_hash: '0'.repeat(64),
      })),
      metrics: metrics.map(({ id }) => ({
        schema: METRIC_RESOURCE_SCHEMA_ID,
        id,
        path: `attest/metrics/${id}.json`,
        content_hash: '0'.repeat(64),
      })),
    },
  };

  return refreshHashes({
    agents,
    contentHashes: {
      agents: {},
      datasets: {},
      manifest: '0'.repeat(64),
      metrics: {},
      tests: {},
    },
    datasets,
    metrics,
    project: manifest,
    projectHash: '0'.repeat(64),
    tests,
  });
};

const request = (fields: Partial<EvalRunRequest> = {}): EvalRunRequest =>
  parseWithSchemaSync(evalRunRequestSchema, {
    schema: COMMAND_REQUEST_SCHEMA_ID,
    command: 'eval.run',
    test_ids: ['alpha'],
    ...fields,
  });

const options = {
  argv: ['eval', 'run', 'alpha', '--output', 'json'],
  output: 'json',
} as const;

const captureResolutionError = (operation: () => void): EvalResolutionError => {
  try {
    operation();
  } catch (error: unknown) {
    if (error instanceof EvalResolutionError) return error;
    throw error;
  }

  throw new Error('Expected resolver to throw an EvalResolutionError.');
};

describe('eval resolver', () => {
  it('rejects shared session agents when local worker directories are configured', () => {
    let project = createProject();
    project = {
      ...project,
      project: {
        ...project.project,
        defaults: {
          eval: { workers: { count: 4, directory: 'workers/{run_id}/{worker_index}' } },
        },
      },
    };
    project = {
      ...project,
      agents: project.agents.map((entry, index) =>
        index === 0
          ? {
              ...entry,
              transport: {
                kind: 'jsonl_bridge',
                lifecycle: 'per_run',
                argv: ['node', './agent.mjs'],
                concurrency: 'multiplexed',
                cancellation_grace_ms: 1000,
              },
            }
          : entry,
      ),
    };
    expect(() => resolveEvalRun(refreshHashes(project), request(), options)).toThrow(
      'Eval worker directories require foreground CLI agents.',
    );
  });

  it('expands direct and dataset cases with stable configured indexes and selected hashes', () => {
    const project = createProject();
    const resolved = resolveEvalRun(project, request(), options);

    expect(
      resolved.cases.map(({ case_id, configured_index, source }) => ({
        case_id,
        configured_index,
        source,
      })),
    ).toEqual([
      { case_id: 'direct-smoke', configured_index: 0, source: { kind: 'direct' } },
      { case_id: 'direct-only', configured_index: 1, source: { kind: 'direct' } },
      {
        case_id: 'dataset-smoke',
        configured_index: 2,
        source: { kind: 'dataset', dataset_id: 'shared' },
      },
      {
        case_id: 'dataset-api',
        configured_index: 3,
        source: { kind: 'dataset', dataset_id: 'shared' },
      },
    ]);
    expect(resolved.cases[0]?.metrics[0]?.threshold).toBe(0.9);
    expect(resolved.snapshot.resource_hashes).toEqual({
      agents: [{ id: 'support', content_hash: project.contentHashes.agents.support }],
      tests: [{ id: 'alpha', content_hash: project.contentHashes.tests.alpha }],
      datasets: [
        {
          id: 'shared',
          data_content_hash: project.contentHashes.datasets.shared?.data,
          metadata_content_hash: project.contentHashes.datasets.shared?.metadata,
        },
      ],
      metrics: [{ id: 'quality', content_hash: project.contentHashes.metrics.quality }],
    });
    expect(resolved.snapshotHash).toHaveLength(64);
  });

  it('freezes sampling coverage and dense execution indexes after dataset filtering', () => {
    const resolved = resolveEvalRun(
      createProject(),
      request({ dataset_ids: ['shared'], sample: { count: 1, seed: 'review' } }),
      options,
    );

    expect(resolved.cases).toHaveLength(1);
    expect(resolved.cases[0]?.configured_index).toBe(0);
    expect(resolved.snapshot.selection).toEqual({
      total_cases: 4,
      matched_cases: 2,
      selected_cases: 1,
      sample: { count: 1, seed: 'review', algorithm: 'hash-rank-v1' },
    });
    expect(resolved.snapshot.selected_cases).toHaveLength(1);
    expect(
      resolveEvalRun(
        createProject(),
        request({ dataset_ids: ['shared'], sample: { count: 1, seed: 'review' } }),
        options,
      ).snapshotHash,
    ).toBe(resolved.snapshotHash);
  });

  it('intersects repeated exact-case and all-tag filters', () => {
    const resolved = resolveEvalRun(
      createProject(),
      request({
        case_ids: ['direct-smoke', 'dataset-smoke', 'dataset-api'],
        tags: ['smoke', 'api'],
      }),
      options,
    );

    expect(resolved.cases.map(({ case_id }) => case_id)).toEqual(['direct-smoke', 'dataset-smoke']);
    expect(resolved.cases.map(({ configured_index }) => configured_index)).toEqual([0, 1]);
  });

  it('resolves all tests plus command, project, test, and built-in execution defaults', () => {
    let project = createProject();

    const allRequest = {
      schema: COMMAND_REQUEST_SCHEMA_ID,
      command: 'eval.run',
      all: true,
      concurrency: 8,
      timeout_ms: 90_000,
      baseline_run_id: BASELINE_RUN_ID,
      junit_path: 'artifacts/eval.xml',
      watch: true,
    } as const satisfies EvalRunRequest;

    const resolved = resolveEvalRun(project, allRequest, {
      argv: ['eval', 'run', '--all', '--watch'],
    });

    expect(resolved.snapshot.selected_test_ids).toEqual(['alpha', 'beta']);
    expect(resolved.selectedTests.map(({ concurrency }) => concurrency)).toEqual([8, 8]);
    expect(resolved.effectiveCommand).toMatchObject({
      command_path: ['eval', 'run'],
      resolved: {
        concurrency: 8,
        timeout_ms: 90_000,
        output: 'human',
        watch: true,
        baseline_run_id: BASELINE_RUN_ID,
        junit_path: 'artifacts/eval.xml',
      },
    });

    const projectDefaults = resolveEvalRun(project, request(), options);
    expect(projectDefaults.effectiveCommand.resolved).toMatchObject({
      concurrency: 6,
      timeout_ms: 120_000,
      output: 'json',
      watch: false,
    });
    expect(projectDefaults.selectedTests[0]?.concurrency).toBe(2);

    project = { ...project, project: { ...project.project, defaults: undefined } };
    const builtIns = resolveEvalRun(project, request(), options);
    expect(builtIns.effectiveCommand.resolved).toMatchObject({
      concurrency: 4,
    });
    expect(builtIns.effectiveCommand.resolved).not.toHaveProperty('timeout_ms');
    expect(builtIns.cases[0]?.attempt_timeout_ms).toBe(30_000);

    const withTestLimit = refreshHashes({
      ...project,
      tests: project.tests.map((test) =>
        test.id === 'alpha'
          ? { ...test, defaults: { ...test.defaults, eval_timeout_ms: 8_000 } }
          : test,
      ),
    });

    const limited = resolveEvalRun(withTestLimit, request(), options);
    expect(limited.effectiveCommand.resolved.timeout_ms).toBe(8_000);
    expect(limited.cases[0]?.attempt_timeout_ms).toBe(30_000);
  });

  it('keeps generated execution ids stable when a case moves into a dataset', () => {
    const directProject = createProject();
    const before = resolveEvalRun(directProject, request({ case_ids: ['direct-smoke'] }), options);
    let movedProject = structuredClone(directProject);
    const movedTest = movedProject.tests.find(({ id }) => id === 'alpha')!;
    const movedCase = movedTest.cases[0]!;
    const dataset = movedProject.datasets[0]!;
    movedProject = refreshHashes({
      ...movedProject,
      tests: movedProject.tests.map((test) =>
        test === movedTest ? { ...test, cases: test.cases.slice(1) } : test,
      ),
      datasets: movedProject.datasets.map((entry) =>
        entry === dataset
          ? {
              ...entry,
              cases: [movedCase, ...entry.cases],
              metadata: { ...entry.metadata, case_count: entry.cases.length + 1 },
            }
          : entry,
      ),
    });
    const after = resolveEvalRun(movedProject, request({ case_ids: ['direct-smoke'] }), options);

    expect(after.cases[0]?.execution_id).toBe(before.cases[0]?.execution_id);
    expect(after.cases[0]?.source).toEqual({ kind: 'dataset', dataset_id: 'shared' });
    expect(after.snapshotHash).not.toBe(before.snapshotHash);
  });

  it('rejects duplicate resolved case ids deterministically', () => {
    let duplicateCase = createProject();
    duplicateCase = {
      ...duplicateCase,
      tests: duplicateCase.tests.map((test, index) =>
        index === 0 ? { ...test, cases: [...test.cases, structuredClone(test.cases[0]!)] } : test,
      ),
    };

    const caseError = captureResolutionError(() =>
      resolveEvalRun(duplicateCase, request(), options),
    );

    expect(caseError.code).toBe('project_invalid');
  });

  it('rejects missing agents, metrics, tests, cases, and hash coverage before execution', () => {
    let missingAgent = createProject();
    missingAgent = {
      ...missingAgent,
      agents: missingAgent.agents.filter(({ id }) => id !== 'support'),
    };
    expect(
      captureResolutionError(() => resolveEvalRun(missingAgent, request(), options)).code,
    ).toBe('project_invalid');

    let missingMetric = createProject();
    missingMetric = { ...missingMetric, metrics: [] };
    expect(
      captureResolutionError(() => resolveEvalRun(missingMetric, request(), options)).code,
    ).toBe('project_invalid');

    let missingHash = createProject();
    const testHashes = { ...missingHash.contentHashes.tests };
    delete testHashes.alpha;
    missingHash = {
      ...missingHash,
      contentHashes: { ...missingHash.contentHashes, tests: testHashes },
    };
    expect(captureResolutionError(() => resolveEvalRun(missingHash, request(), options)).code).toBe(
      'project_invalid',
    );

    const missingTest = captureResolutionError(() =>
      resolveEvalRun(createProject(), request({ test_ids: ['absent'] }), options),
    );

    expect(missingTest.code).toBe('resource_not_found');
    expect(missingTest.details).toMatchObject({ missing_ids: ['absent'], resource_type: 'test' });

    const missingCase = captureResolutionError(() =>
      resolveEvalRun(createProject(), request({ case_ids: ['absent'] }), options),
    );

    expect(missingCase.code).toBe('resource_not_found');
    expect(missingCase.details).toMatchObject({ missing_ids: ['absent'], resource_type: 'case' });
  });

  it('reports empty all/tag selections without creating an empty snapshot', () => {
    let emptyProject = createProject();
    emptyProject = { ...emptyProject, tests: [] };
    emptyProject = {
      ...emptyProject,
      project: {
        ...emptyProject.project,
        resources: { ...emptyProject.project.resources, tests: [] },
      },
    };
    emptyProject = { ...emptyProject, contentHashes: { ...emptyProject.contentHashes, tests: {} } };

    const allRequest = {
      schema: COMMAND_REQUEST_SCHEMA_ID,
      command: 'eval.run',
      all: true,
    } as const satisfies EvalRunRequest;

    expect(
      captureResolutionError(() => resolveEvalRun(emptyProject, allRequest, options)).code,
    ).toBe('resource_not_found');

    const tagError = captureResolutionError(() =>
      resolveEvalRun(createProject(), request({ tags: ['nonexistent'] }), options),
    );

    expect(tagError.code).toBe('resource_not_found');
    expect(tagError.message).toBe('No cases matched the eval selection.');
    expect(tagError.hint).toContain('Asked for tag nonexistent.');
  });

  it('is order-stable across non-semantic loaded collection reordering', () => {
    const firstProject = createProject();
    let reordered = structuredClone(firstProject);
    reordered = { ...reordered, agents: reordered.agents.toReversed() };
    reordered = { ...reordered, datasets: reordered.datasets.toReversed() };
    reordered = { ...reordered, metrics: reordered.metrics.toReversed() };
    reordered = { ...reordered, tests: reordered.tests.toReversed() };

    const first = resolveEvalRun(firstProject, request(), options);
    const second = resolveEvalRun(reordered, request(), options);
    expect(second).toEqual(first);
  });

  it('records first-turn-only in the snapshot and request without changing full-run hashes', () => {
    const project = createProject();
    const full = resolveEvalRun(project, request(), options);
    const create = resolveEvalRun(project, request({ first_turn_only: true }), options);

    expect(create.snapshot.first_turn_only).toBe(true);
    expect(create.effectiveCommand.request.first_turn_only).toBe(true);
    expect(create.snapshotHash).not.toBe(full.snapshotHash);
    expect(resolveEvalRun(project, request({ first_turn_only: false }), options).snapshotHash).toBe(
      full.snapshotHash,
    );
  });

  it('binds snapshot hashes to the current project hash and rejects stale callers', () => {
    const firstProject = createProject();
    let changedProject = structuredClone(firstProject);
    changedProject = { ...changedProject, projectHash: 'f'.repeat(64) };
    const first = resolveEvalRun(firstProject, request(), options);
    const changed = resolveEvalRun(changedProject, request(), options);

    expect(changed.snapshotHash).not.toBe(first.snapshotHash);
    expect(changed.cases[0]?.execution_id).toBe(first.cases[0]?.execution_id);

    const stale = captureResolutionError(() =>
      resolveEvalRun(changedProject, request(), {
        ...options,
        expectedProjectHash: firstProject.projectHash,
      }),
    );

    expect(stale.code).toBe('project_changed');
    expect(stale.details).toEqual({
      current_hash: changedProject.projectHash,
      expected_hash: firstProject.projectHash,
    });
  });
});

it('lets a turn re-enable a case-disabled metric and keeps its inherited threshold in the snapshot', () => {
  const initial = createProject();
  const [alpha, beta] = initial.tests;

  const project = refreshHashes({
    ...initial,
    tests: [
      {
        ...alpha!,
        cases: [
          {
            id: 'story',
            input: 'hello',
            metric_overrides: [{ metric_id: 'quality', enabled: false, threshold: 0.92 }],
            story: {
              turns: [
                {
                  id: 'reply',
                  input: 'yes',
                  metric_overrides: [{ metric_id: 'quality', enabled: true }],
                },
              ],
            },
          },
        ],
      },
      beta!,
    ],
  });

  const resolved = resolveEvalRun(project, request({ case_ids: ['story'] }), options);
  expect(resolved.cases[0]?.metrics).toEqual([]);
  expect(resolved.cases[0]?.storyMetrics?.[0]).toMatchObject([
    { metric: { id: 'quality' }, threshold: 0.92 },
  ]);
  expect(resolved.snapshot.resource_hashes.metrics.map(({ id }) => id)).toEqual(['quality']);
});

it('rejects an unknown writer resource during resolution', () => {
  const initial = createProject();
  const [alpha, beta] = initial.tests;

  const project = refreshHashes({
    ...initial,
    tests: [{ ...alpha!, turn_writer: { agent_id: 'missing' } }, beta!],
  });

  expect(captureResolutionError(() => resolveEvalRun(project, request(), options))).toMatchObject({
    code: 'project_invalid',
    message: 'Test alpha references missing turn writer agent missing.',
  });
});
