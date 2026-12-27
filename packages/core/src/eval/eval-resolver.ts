import {
  parseWithSchemaSync,
  evalRunEffectiveCommandSchema,
  evalRunSnapshotSchema,
  type AgentResource,
  type EvalRunEffectiveCommand,
  type EvalRunRequest,
  type EvalRunSelectedCase,
  type EvalRunSnapshot,
  type MetricResource,
  type TestCase,
  type TestResource,
} from '@attest/contracts';

import { missingTurnWriter } from './turn-writer.js';
import { selectCases, CaseSelectionError } from './select-cases.js';
import { contentHash } from '../internal/canonical-json.js';

import { EvalResolutionError } from './resolution-project.js';
import type { ResolutionProject } from './resolution-project.js';
import {
  assertSnapshotHashes,
  createExecutionId,
  expandTestCases,
  resolveMetrics,
  type ResolvedEvalMetric,
} from './eval-case-expansion.js';

const DEFAULT_EVAL_CONCURRENCY = 4;

const DEFAULT_EVAL_TIMEOUT_MS = 60_000;

type EvalResolverOptions = {
  argv: readonly string[];
  defaultConcurrency?: number;
  defaultTimeoutMs?: number;
  expectedProjectHash?: string;
};

type ResolvedEvalCaseInput = {
  agent: AgentResource;
  attempt_timeout_ms: number;
  case: TestCase;
  case_id: string;
  concurrency: number;
  configured_index: number;
  execution_id: string;
  metrics: ResolvedEvalMetric[];
  storyMetrics?: readonly ResolvedEvalMetric[][];
  turnWriter?: { agent: AgentResource } | { model: string };
  source: EvalRunSelectedCase['source'];
  test: TestResource;
  test_id: string;
};

type ResolvedEvalTestInput = {
  agent: AgentResource;
  concurrency: number;
  test: TestResource;
  turnWriter?: ResolvedEvalCaseInput['turnWriter'];
};

type EvalCaseCandidate = Pick<ResolvedEvalCaseInput, 'case' | 'source' | 'test_id'> &
  ResolvedEvalTestInput;

type ResolvedEvalRun = Readonly<{
  cases: readonly ResolvedEvalCaseInput[];
  effectiveCommand: EvalRunEffectiveCommand;
  resources: {
    agents: AgentResource[];
    datasets: ResolutionProject['datasets'];
    metrics: MetricResource[];
    tests: TestResource[];
  };
  selectedTests: ResolvedEvalTestInput[];
  snapshot: EvalRunSnapshot;
  snapshotHash: string;
}>;

/**
 * Resolves one loaded project and validated eval request into execution-ready
 * resource/case inputs plus the content-addressed snapshot metadata. It performs no I/O or writes.
 */
const resolveEvalRun = (
  project: ResolutionProject,
  request: EvalRunRequest,
  options: EvalResolverOptions,
): ResolvedEvalRun => {
  assertSnapshotHashes(project);

  if (
    options.expectedProjectHash !== undefined &&
    options.expectedProjectHash !== project.projectHash
  ) {
    throw new EvalResolutionError(
      'project_changed',
      'The project changed before eval resolution.',
      {
        details: {
          current_hash: project.projectHash,
          expected_hash: options.expectedProjectHash,
        },
      },
    );
  }

  if (options.argv.length === 0) {
    throw new EvalResolutionError(
      'cli_usage',
      'Effective eval command metadata requires non-empty argv.',
    );
  }

  const testsById = new Map(project.tests.map((test) => [test.id, test]));

  const selectedTestIds =
    'all' in request ? project.project.resources.tests.map(({ id }) => id) : [...request.test_ids];

  if (selectedTestIds.length === 0) {
    throw new EvalResolutionError(
      'resource_not_found',
      'No tests are defined for `--all` selection.',
      {
        details: { resource_type: 'test' },
      },
    );
  }

  const missingTestIds = selectedTestIds.filter((id) => !testsById.has(id));

  if (missingTestIds.length > 0) {
    throw new EvalResolutionError(
      'resource_not_found',
      'One or more selected test ids do not exist.',
      {
        details: { missing_ids: missingTestIds, resource_type: 'test' },
      },
    );
  }

  const projectConcurrency =
    project.project.defaults?.concurrency ?? options.defaultConcurrency ?? DEFAULT_EVAL_CONCURRENCY;

  const execution = project.project.defaults?.eval;
  const workerCount = execution?.workers?.count;

  if (
    workerCount !== undefined &&
    request.concurrency !== undefined &&
    request.concurrency !== workerCount
  ) {
    throw new EvalResolutionError(
      'cli_usage',
      '`--concurrency` must equal the configured eval worker count.',
      { details: { concurrency: request.concurrency, worker_count: workerCount } },
    );
  }

  const concurrency = workerCount ?? request.concurrency ?? projectConcurrency;

  const timeoutMs =
    request.timeout_ms ??
    project.project.defaults?.eval_timeout_ms ??
    options.defaultTimeoutMs ??
    DEFAULT_EVAL_TIMEOUT_MS;

  const agentsById = new Map(project.agents.map((agent) => [agent.id, agent]));

  const overrideAgent =
    request.agent_id === undefined ? undefined : agentsById.get(request.agent_id);

  if (request.agent_id !== undefined && overrideAgent === undefined) {
    const availableIds = [...agentsById.keys()].sort();

    throw new EvalResolutionError(
      'resource_not_found',
      `Agent ${request.agent_id} was not found.`,
      {
        path: request.agent_id,
        hint:
          availableIds.length === 0
            ? 'Add an agent first.'
            : `Choose an agent from ${availableIds.join(', ')}.`,
        details: { agent_id: request.agent_id, available_ids: availableIds },
      },
    );
  }

  const datasetsById = new Map(project.datasets.map((dataset) => [dataset.metadata.id, dataset]));
  const metricsById = new Map(project.metrics.map((metric) => [metric.id, metric]));
  const selectedTests: ResolvedEvalTestInput[] = [];
  const candidates: EvalCaseCandidate[] = [];

  selectedTestIds.forEach((testId) => {
    const test = testsById.get(testId)!;
    const agent = overrideAgent ?? agentsById.get(test.agent_id);

    if (agent === undefined) {
      throw new EvalResolutionError(
        'project_invalid',
        `Test ${test.id} references missing agent ${test.agent_id}.`,
        { details: { agent_id: test.agent_id, test_id: test.id } },
      );
    }

    if (workerCount !== undefined && agent.transport.kind !== 'native_cli') {
      throw new EvalResolutionError(
        'project_invalid',
        'Eval worker directories require native_cli agents.',
        {
          path: `/agents/${agent.id}/transport/kind`,
          hint: 'Use a native_cli agent, or omit workers to use lifecycle hooks with this transport.',
        },
      );
    }

    if (
      agent.transport.kind === 'native_cli' &&
      agent.transport.sandbox !== undefined &&
      (agent.transport.sandbox.artifacts?.length ?? 0) > 0 &&
      workerCount === undefined &&
      agent.transport.sandbox.artifact_directory === undefined
    ) {
      throw new EvalResolutionError(
        'project_invalid',
        'Sandbox artifacts require eval workers or artifact_directory.',
        {
          path: `/agents/${agent.id}/transport/sandbox/artifact_directory`,
          hint: 'Configure eval workers or a project-relative artifact directory.',
        },
      );
    }

    const testConcurrency =
      workerCount ?? request.concurrency ?? test.defaults?.concurrency ?? projectConcurrency;

    let turnWriter: ResolvedEvalCaseInput['turnWriter'];

    if (test.turn_writer && 'agent_id' in test.turn_writer) {
      const writer = agentsById.get(test.turn_writer.agent_id);

      if (writer === undefined)
        throw new EvalResolutionError(
          'project_invalid',
          `Test ${test.id} references missing turn writer agent ${test.turn_writer.agent_id}.`,
        );
      turnWriter = { agent: writer };
    } else {
      turnWriter = test.turn_writer;
    }

    const selectedTest = { agent, concurrency: testConcurrency, test, turnWriter };
    selectedTests.push(selectedTest);

    for (const expanded of expandTestCases(test, datasetsById)) {
      candidates.push({ ...selectedTest, ...expanded, test_id: test.id });
    }
  });

  let selection: ReturnType<typeof selectCases<EvalCaseCandidate>>;

  try {
    selection = selectCases(candidates, request);
  } catch (error) {
    if (!(error instanceof CaseSelectionError)) throw error;
    throw new EvalResolutionError(
      error.code === 'invalid_selection' ? 'cli_usage' : 'resource_not_found',
      error.message,
      { details: error.details },
    );
  }

  // Assign execution metadata only after filtering and sampling fix the configured order.
  const cases = selection.cases.map(
    (
      { agent, case: testCase, concurrency, source, test, test_id, turnWriter },
      configured_index,
    ) => {
      const missing = missingTurnWriter(test, testCase);

      if (missing) throw new EvalResolutionError('project_invalid', missing.message, missing);

      return {
        agent,
        attempt_timeout_ms: test.defaults?.timeout_ms ?? agent.timeouts?.attempt_ms ?? timeoutMs,
        case: testCase,
        case_id: testCase.id,
        concurrency,
        configured_index,
        execution_id: createExecutionId(project.project.project_id, test_id, testCase.id),
        metrics: resolveMetrics(test, testCase, metricsById),
        storyMetrics: testCase.story?.turns.map((turn) =>
          resolveMetrics(test, testCase, metricsById, turn.metric_overrides),
        ),
        turnWriter,
        source,
        test,
        test_id,
      };
    },
  );

  const selectedAgentIds = new Set(
    selectedTests.flatMap(({ agent, turnWriter }) =>
      turnWriter && 'agent' in turnWriter ? [agent.id, turnWriter.agent.id] : [agent.id],
    ),
  );

  const selectedDatasetIds = new Set(
    cases.flatMap(({ source }) => (source.kind === 'dataset' ? [source.dataset_id] : [])),
  );

  const selectedMetricIds = new Set(
    cases.flatMap(({ metrics, storyMetrics }) =>
      [metrics, ...(storyMetrics ?? [])].flatMap((group) => group.map(({ metric }) => metric.id)),
    ),
  );

  const byId = <T extends { id: string }>(left: T, right: T): number =>
    left.id.localeCompare(right.id);

  const selectedAgents = project.agents.filter(({ id }) => selectedAgentIds.has(id)).sort(byId);
  const selectedTestsResources = selectedTests.map(({ test }) => test);

  const selectedDatasets = project.datasets
    .filter(({ metadata }) => selectedDatasetIds.has(metadata.id))
    .sort((left, right) => left.metadata.id.localeCompare(right.metadata.id));

  const selectedMetrics = project.metrics.filter(({ id }) => selectedMetricIds.has(id)).sort(byId);

  let snapshotMode: Pick<EvalRunSnapshot, 'agent_id' | 'first_turn_only'> = {};

  if (overrideAgent !== undefined) snapshotMode = { agent_id: overrideAgent.id };

  // Omit the default mode so existing full-run snapshot hashes stay stable.
  if (request.first_turn_only) snapshotMode = { ...snapshotMode, first_turn_only: true };

  const snapshot = parseWithSchemaSync(evalRunSnapshotSchema, {
    ...snapshotMode,
    project_id: project.project.project_id,
    project_hash: project.projectHash,
    resource_hashes: {
      agents: selectedAgents.map(({ id }) => ({
        id,
        content_hash: project.contentHashes.agents[id],
      })),
      tests: [...selectedTestsResources].sort(byId).map(({ id }) => ({
        id,
        content_hash: project.contentHashes.tests[id],
      })),
      datasets: selectedDatasets.map(({ metadata: { id } }) => ({
        id,
        data_content_hash: project.contentHashes.datasets[id]!.data,
        metadata_content_hash: project.contentHashes.datasets[id]!.metadata,
      })),
      metrics: selectedMetrics.map(({ id }) => ({
        id,
        content_hash: project.contentHashes.metrics[id],
      })),
    },
    selected_test_ids: selectedTestIds,
    selection: selection.summary,
    selected_cases: cases.map(({ configured_index, test_id, case_id, source }) => ({
      configured_index,
      test_id,
      case_id,
      source,
    })),
  });

  let resolved: EvalRunEffectiveCommand['resolved'] = {
    concurrency,
    timeout_ms: timeoutMs,
    output: request.output,
    watch: 'watch' in request ? (request.watch ?? false) : false,
  };

  if (execution !== undefined) resolved = { ...resolved, execution };

  if (request.baseline_run_id !== undefined)
    resolved = { ...resolved, baseline_run_id: request.baseline_run_id };

  if (request.junit_path !== undefined) resolved = { ...resolved, junit_path: request.junit_path };

  const effectiveCommand = parseWithSchemaSync(evalRunEffectiveCommandSchema, {
    command_path: ['eval', 'run'],
    argv: [...options.argv],
    request,
    resolved,
  });

  return {
    cases,
    effectiveCommand,
    resources: {
      agents: selectedAgents,
      datasets: selectedDatasets,
      metrics: selectedMetrics,
      tests: selectedTestsResources,
    },
    selectedTests,
    snapshot,
    snapshotHash: contentHash(snapshot),
  };
};

export {
  resolveEvalRun,
  type ResolvedEvalCaseInput,
  type ResolvedEvalRun,
  type EvalResolverOptions,
};
