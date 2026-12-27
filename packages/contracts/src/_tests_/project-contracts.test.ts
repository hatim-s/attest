import { assertionCheckSchema } from '../metric/protocol.js';
import { parseMetricResult, parseWithSchema } from '../schema/parse.js';
import { describe, expect, it } from 'vitest';

import { agentResourceSchema, type AgentResource } from '../project/resources/agent.js';
import { testCaseSchema, type TestCase } from '../project/resources/case.js';
import { commandRequestSchema, type CommandRequest } from '../cli/command-request.js';
import { datasetResourceSchema, type DatasetResource } from '../project/resources/dataset.js';
import { metricResourceSchema, type MetricResource } from '../project/resources/metric.js';
import { projectManifestSchema, type ProjectManifest } from '../project/manifest.js';
import { projectResourcesSchema } from '../project/resources-snapshot.js';
import { testResourceSchema, type TestResource } from '../project/resources/test.js';
import { relativePathSchema } from '../project/shared.js';
import { evalExecutionConfigSchema } from '../project/eval-execution.js';
import {
  AGENT_RESOURCE_SCHEMA_ID,
  CASE_SCHEMA_ID,
  COMMAND_REQUEST_SCHEMA_ID,
  DATASET_SCHEMA_ID,
  METRIC_RESOURCE_SCHEMA_ID,
  PROJECT_SCHEMA_ID,
  TEST_RESOURCE_SCHEMA_ID,
} from '../schema/identifiers.js';

const contentHash = 'a'.repeat(64);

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

const testCase: TestCase = {
  id: 'refund-basic',
  input: { question: 'How do refunds work?' },
  expected: { contains: '30 days' },
  tags: ['refund'],
};

const dataset: DatasetResource = {
  schema: DATASET_SCHEMA_ID,
  case_schema: CASE_SCHEMA_ID,
  id: 'refund-regression',
  name: 'Refund regression',
  case_count: 1,
};

const emptyDataset = { ...dataset, case_count: 0 as const };

const metric: MetricResource = {
  schema: METRIC_RESOURCE_SCHEMA_ID,
  id: 'correct',
  name: 'Correct',
  definition: {
    kind: 'assertion',
    assertions: [{ contains: { path: '$.output', value: '30 days' } }],
  },
};

const test: TestResource = {
  schema: TEST_RESOURCE_SCHEMA_ID,
  id: 'refund',
  name: 'Refund',
  agent_id: agent.id,
  cases: [],
  datasets: [{ dataset_id: dataset.id, tags: ['refund'] }],
  metrics: [{ metric_id: metric.id }],
};

const project: ProjectManifest = {
  schema: PROJECT_SCHEMA_ID,
  project_id: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
  name: 'support',
  defaults: {
    eval: {
      workers: {
        count: 4,
        directory: '.attest/runs/{run_id}/workers/{worker_index}',
      },
      hooks: {
        before_run: { argv: ['node', 'scripts/prepare-run.mjs'], timeout_ms: 30_000 },
        before_case: { argv: ['node', 'scripts/prepare-case.mjs'] },
        after_case: { argv: ['node', 'scripts/archive-case.mjs'] },
        after_run: { argv: ['node', 'scripts/archive-run.mjs'] },
      },
      metric_sandbox: { kind: 'vercel', image: 'node22' },
    },
  },
  resources: {
    agents: [
      {
        id: agent.id,
        schema: AGENT_RESOURCE_SCHEMA_ID,
        path: `attest/agents/${agent.id}.json`,
        content_hash: contentHash,
      },
    ],
    tests: [
      {
        id: test.id,
        schema: TEST_RESOURCE_SCHEMA_ID,
        path: `attest/tests/${test.id}.json`,
        content_hash: contentHash,
      },
    ],
    datasets: [
      {
        id: dataset.id,
        schema: DATASET_SCHEMA_ID,
        data_path: `attest/datasets/${dataset.id}.jsonl`,
        data_content_hash: contentHash,
        metadata_path: `attest/datasets/${dataset.id}.meta.json`,
        metadata_content_hash: contentHash,
      },
    ],
    metrics: [
      {
        id: metric.id,
        schema: METRIC_RESOURCE_SCHEMA_ID,
        path: `attest/metrics/${metric.id}.json`,
        content_hash: contentHash,
      },
    ],
  },
};

const validProjectResources = {
  project,
  agents: [agent],
  tests: [test],
  datasets: [{ metadata: dataset, cases: [testCase] }],
  metrics: [metric],
};

describe('authored resource contracts', () => {
  it('accepts one complete, strictly typed project snapshot', () => {
    expect(parseWithSchema(projectResourcesSchema, validProjectResources).ok).toBe(true);
  });

  it.each([
    ['project', projectManifestSchema, project],
    ['agent', agentResourceSchema, agent],
    ['test', testResourceSchema, test],
    ['case', testCaseSchema, testCase],
    ['dataset', datasetResourceSchema, dataset],
    ['metric', metricResourceSchema, metric],
  ])('rejects unknown fields in the %s contract', (_name, schema, value) => {
    expect(parseWithSchema(schema, { ...value, unexpected: true }).ok).toBe(false);
  });

  it('requires canonical project resource paths', () => {
    const candidate = {
      ...project,
      resources: {
        ...project.resources,
        agents: project.resources.agents.map((entry, index) =>
          index === 0 ? { ...entry, path: 'agents/support.json' } : entry,
        ),
      },
    };

    const result = parseWithSchema(projectManifestSchema, candidate);

    expect(result.ok).toBe(false);

    if (result.ok) {
      return;
    }

    expect(result.error.issues[0]).toMatchObject({
      path: ['resources', 'agents', 0, 'path'],
      message: 'must equal canonical path attest/agents/support.json',
    });
  });

  it.each(['C:\\secret', 'C:/secret', 'C:secret'])(
    'rejects the Windows drive-qualified relative path %s',
    (path) => {
      expect(parseWithSchema(relativePathSchema, path).ok).toBe(false);
      expect(parseWithSchema(relativePathSchema, 'secrets/token.txt').ok).toBe(true);
    },
  );

  it('rejects duplicate generated manifest ids before loading resources', () => {
    const candidate = {
      ...project,
      resources: {
        ...project.resources,
        agents: [...project.resources.agents, project.resources.agents[0]!],
      },
    };

    const result = parseWithSchema(projectManifestSchema, candidate);

    expect(result.ok).toBe(false);

    if (result.ok) {
      return;
    }

    expect(result.error.issues).toContainEqual(
      expect.objectContaining({ path: ['resources', 'agents', 1, 'id'] }),
    );
  });

  it('reports duplicate loaded dataset ids at metadata.id while aggregating other errors', () => {
    const candidate = {
      ...validProjectResources,
      datasets: [...validProjectResources.datasets, validProjectResources.datasets[0]!],
      tests: validProjectResources.tests.map((entry, index) =>
        index === 0 ? { ...entry, agent_id: 'missing-agent' } : entry,
      ),
    };

    const result = parseWithSchema(projectResourcesSchema, candidate);

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.error.issues.map(({ path }) => path)).toEqual(
        expect.arrayContaining([
          ['datasets', 1, 'metadata', 'id'],
          ['tests', 0, 'agent_id'],
        ]),
      );
    }
  });

  it('aggregates manifest, reference, row-count, and resolved-case collision failures', () => {
    const candidate = {
      ...validProjectResources,
      project: {
        ...validProjectResources.project,
        resources: {
          ...validProjectResources.project.resources,
          agents: validProjectResources.project.resources.agents.map((entry, index) =>
            index === 0 ? { ...entry, id: 'unloaded' } : entry,
          ),
        },
      },
      tests: validProjectResources.tests.map((entry, index) =>
        index === 0
          ? {
              ...entry,
              agent_id: 'missing-agent',
              metrics: entry.metrics.map((metric, metricIndex) =>
                metricIndex === 0 ? { ...metric, metric_id: 'missing-metric' } : metric,
              ),
              cases: [...entry.cases, testCase],
            }
          : entry,
      ),
      datasets: validProjectResources.datasets.map((entry, index) =>
        index === 0 ? { ...entry, metadata: { ...entry.metadata, case_count: 2 } } : entry,
      ),
    };

    const result = parseWithSchema(projectResourcesSchema, candidate);

    expect(result.ok).toBe(false);

    if (result.ok) {
      return;
    }

    expect(result.error.issues.map(({ path }) => path)).toEqual(
      expect.arrayContaining([
        ['project', 'resources', 'agents', 0, 'id'],
        ['agents', 0, 'id'],
        ['datasets', 0, 'metadata', 'case_count'],
        ['tests', 0, 'agent_id'],
        ['tests', 0, 'metrics', 0, 'metric_id'],
        ['tests', 0, 'datasets', 0, 'dataset_id'],
      ]),
    );
  });
});

describe('eval execution defaults contract', () => {
  const execution = project.defaults?.eval;

  it('accepts strict worker isolation, every lifecycle hook and a metric sandbox', () => {
    expect(execution).toBeDefined();
    expect(parseWithSchema(evalExecutionConfigSchema, execution).ok).toBe(true);
  });

  it.each([
    { workers: { count: 0, directory: 'work/{worker_index}' } },
    { workers: { count: 2.5, directory: 'work/{worker_index}' } },
    { workers: { count: 2, directory: '/tmp/work/{worker_index}' } },
    { workers: { count: 2, directory: 'work/../{worker_index}' } },
    { workers: { count: 2, directory: 'work/{case_id}' } },
    { workers: { count: 1, directory: '.' } },
    { workers: { count: 1, directory: './.' } },
    { hooks: { before_run: { argv: [] } } },
    { hooks: { before_case: { argv: [''] } } },
    { hooks: { after_case: { argv: ['node'], timeout_ms: 0 } } },
    { hooks: { after_run: { argv: ['node'], shell: true } } },
    { metric_sandbox: { kind: 'docker' } },
    { metric_sandbox: { kind: 'vercel', image: '' } },
    { metric_sandbox: { kind: 'vercel', files: [] } },
  ])('rejects invalid or unknown eval execution fields in %#', (candidate) => {
    expect(parseWithSchema(evalExecutionConfigSchema, candidate).ok).toBe(false);
  });
});

describe('agent transport contract', () => {
  const transports: AgentResource['transport'][] = [
    agent.transport,
    {
      kind: 'native_cli',
      lifecycle: 'per_case',
      argv: ['node', 'agent.mjs'],
      sandbox: {
        kind: 'vercel',
        image: 'node:22',
        files: [{ source: 'src/agent.mjs', destination: 'workspace/agent.mjs', mode: 0o755 }],
        artifacts: [{ source: 'workspace/output.json', destination: 'artifacts/output.json' }],
        artifact_directory: '.attest/artifacts',
      },
    },
    {
      kind: 'background_cli',
      lifecycle: 'per_run',
      start_argv: ['node', 'server.mjs'],
      readiness: { kind: 'http', url: 'http://127.0.0.1:3000/ready' },
      invoke: { url: 'http://127.0.0.1:3000/invoke', method: 'POST' },
      extraction: { result_pointer: '/output' },
      stop_timeout_ms: 1_000,
    },
    {
      kind: 'jsonl_bridge',
      lifecycle: 'per_run',
      argv: ['node', 'bridge.mjs'],
      concurrency: 'multiplexed',
      cancellation_grace_ms: 500,
    },
    {
      kind: 'http',
      lifecycle: 'external',
      response_mode: 'mapped',
      request: { url: 'https://example.com/invoke', method: 'POST' },
      extraction: { result_pointer: '/answer' },
    },
    {
      kind: 'polling',
      lifecycle: 'external',
      submit: { url: 'https://example.com/jobs', method: 'POST' },
      job_id_pointer: '/job_id',
      status_url_template: 'https://example.com/jobs/{{job_id}}',
      status_pointer: '/status',
      success_values: ['done'],
      failure_values: ['failed'],
      extraction: { result_pointer: '/result' },
      minimum_interval_ms: 100,
      maximum_interval_ms: 5_000,
    },
    {
      kind: 'stream',
      lifecycle: 'external',
      format: 'custom',
      framing: 'sse',
      request: { url: 'https://example.com/events', method: 'POST' },
      terminal_pointer: '/type',
      terminal_values: ['result'],
      result_pointer: '/output',
    },
    {
      kind: 'websocket',
      lifecycle: 'per_run',
      connection_mode: 'multiplexed',
      framing: 'text_json',
      url: 'wss://example.com/invoke',
      request_template: { request_id: '{{request_id}}' },
      request_id_pointer: '/request_id',
      acknowledgement_pointer: '/acknowledged',
      acknowledgement_values: [true],
      result_pointer: '/output',
      error_pointer: '/error',
      trace_pointer: '/trace',
      open_timeout_ms: 5_000,
      message_idle_timeout_ms: 30_000,
      attempt_timeout_ms: 60_000,
      ping_interval_ms: 10_000,
      close_timeout_ms: 5_000,
      retry_boundary: 'before_acknowledgement',
      replay_after_acknowledgement: false,
    },
    {
      kind: 'callback',
      lifecycle: 'external',
      trigger: { url: 'https://example.com/trigger', method: 'POST' },
      idempotency_header: 'Idempotency-Key',
      artifact_fetch: { url: 'https://example.com/artifacts/{{artifact_id}}', method: 'GET' },
      trace_fetch: { url: 'https://example.com/traces/{{trace_ref}}', method: 'GET' },
      receiver: { listen_port: 0, public_url: 'https://attest.example.com' },
    },
  ];

  it.each(transports)('accepts the $kind transport definition', (transport) => {
    expect(parseWithSchema(agentResourceSchema, { ...agent, transport }).ok).toBe(true);
  });

  it.each([{ kind: 'native_cli' }, { kind: 'mapped_cli', stdout: 'text' }])(
    'accepts a fresh cwd for $kind and rejects it with a sandbox',
    (foreground) => {
      const transport = {
        ...foreground,
        lifecycle: 'per_case',
        argv: ['node', 'agent.mjs'],
        cwd: { fresh: true },
      };

      expect(parseWithSchema(agentResourceSchema, { ...agent, transport }).ok).toBe(true);

      const sandbox = { kind: 'vercel', files: [] };

      const result = parseWithSchema(agentResourceSchema, {
        ...agent,
        transport: { ...transport, sandbox },
      });

      expect(result.ok).toBe(false);

      if (result.ok) return;
      expect(result.error.issues).toContainEqual(
        expect.objectContaining({
          path: ['transport', 'cwd'],
          message: 'A sandbox already starts in its own workspace.',
        }),
      );
    },
  );

  it('accepts a Vercel sandbox without uploads', () => {
    const transport = {
      kind: 'native_cli',
      lifecycle: 'per_case',
      argv: ['node', 'agent.mjs'],
      sandbox: { kind: 'vercel', files: [], artifacts: [] },
    };

    expect(parseWithSchema(agentResourceSchema, { ...agent, transport }).ok).toBe(true);
  });

  it.each([
    { kind: 'vercel', files: [{ source: '../agent.mjs', destination: 'agent.mjs' }] },
    { kind: 'vercel', files: [{ source: 'agent.mjs', destination: '/agent.mjs' }] },
    { kind: 'vercel', files: [{ source: 'agent.mjs', destination: 'agent.mjs', mode: 0o1000 }] },
    { kind: 'vercel', image: '', files: [] },
    { kind: 'vercel', files: [{ source: 'src/*.mjs', destination: 'agent.mjs' }] },
    {
      kind: 'vercel',
      files: [
        { source: 'src/agent.mjs', destination: 'agent.mjs' },
        { source: 'src/helper.mjs', destination: 'agent.mjs' },
      ],
    },
    {
      kind: 'vercel',
      files: [],
      artifacts: [
        { source: 'one.json', destination: 'output.json' },
        { source: 'two.json', destination: 'output.json' },
      ],
    },
    { kind: 'vercel', files: [], unexpected: true },
  ])('rejects an invalid Vercel sandbox definition in %#', (sandbox) => {
    const transport = {
      kind: 'native_cli',
      lifecycle: 'per_case',
      argv: ['node', 'agent.mjs'],
      sandbox,
    };

    expect(parseWithSchema(agentResourceSchema, { ...agent, transport }).ok).toBe(false);
  });

  it.each([
    ['files', './output.json', 'output.json'],
    ['files', 'artifacts//output.json', 'artifacts/output.json'],
    ['files', 'artifacts\\output.json', 'artifacts/output.json'],
    ['files', 'artifacts/./output.json', 'artifacts/output.json'],
    ['artifacts', 'results\\output.json', 'results/output.json'],
  ] as const)('rejects aliased sandbox %s destinations %s and %s', (list, first, second) => {
    const entries = [
      { source: 'one.json', destination: first },
      { source: 'two.json', destination: second },
    ];

    const sandbox =
      list === 'files'
        ? { kind: 'vercel', files: entries }
        : { kind: 'vercel', files: [], artifacts: entries };

    const transport = {
      kind: 'native_cli',
      lifecycle: 'per_case',
      argv: ['node', 'agent.mjs'],
      sandbox,
    };

    const result = parseWithSchema(agentResourceSchema, { ...agent, transport });
    expect(result.ok).toBe(false);

    if (result.ok) return;
    expect(result.error.issues).toContainEqual(
      expect.objectContaining({ path: ['transport', 'sandbox', list, 1, 'destination'] }),
    );
  });

  it('accepts RFC 6901 redaction pointers to prototype-named JSON keys', () => {
    expect(
      parseWithSchema(agentResourceSchema, {
        ...agent,
        redaction: { event_pointers: ['/constructor', '/prototype', '/__proto__'] },
      }).ok,
    ).toBe(true);
  });

  it('validates all polling invariants', () => {
    const polling = transports.find((transport) => transport.kind === 'polling');
    expect(polling?.kind).toBe('polling');

    if (polling?.kind !== 'polling') throw new Error('Expected polling fixture.');
    expect(
      parseWithSchema(agentResourceSchema, {
        ...agent,
        transport: { ...polling, status_url_template: undefined },
      }).ok,
    ).toBe(false);
    expect(
      parseWithSchema(agentResourceSchema, {
        ...agent,
        transport: { ...polling, status_url_pointer: '/url' },
      }).ok,
    ).toBe(false);
    expect(
      parseWithSchema(agentResourceSchema, {
        ...agent,
        transport: { ...polling, failure_values: ['done'] },
      }).ok,
    ).toBe(false);
    expect(
      parseWithSchema(agentResourceSchema, {
        ...agent,
        transport: { ...polling, minimum_interval_ms: 6_000 },
      }).ok,
    ).toBe(false);
  });

  it.each([
    [{ trigger: { url: 'https://example.com/trigger', method: 'GET' } }, ['trigger', 'method']],
    [
      { trigger: { url: 'https://example.com/trigger', method: 'POST', body: { input: 1 } } },
      ['trigger', 'body'],
    ],
    [
      { artifact_fetch: { url: 'https://example.com/artifacts/{{artifact_id}}', method: 'POST' } },
      ['artifact_fetch', 'method'],
    ],
    [
      { trace_fetch: { url: 'https://example.com/traces/{{trace_ref}}', method: 'PUT' } },
      ['trace_fetch', 'method'],
    ],
    [{ receiver: { listen_port: 65_536 } }, ['receiver', 'listen_port']],
    [{ receiver: { public_url: 'ftp://attest.example.com' } }, ['receiver', 'public_url']],
  ] as const)('rejects the callback transport change %j', (change, path) => {
    const callback = transports.find((transport) => transport.kind === 'callback');

    const result = parseWithSchema(agentResourceSchema, {
      ...agent,
      transport: { ...callback, ...change },
    });

    expect(result.ok).toBe(false);

    if (result.ok) return;
    expect(result.error.issues).toContainEqual(
      expect.objectContaining({ path: ['transport', ...path] }),
    );
  });

  it('accepts artifact limits and rejects non-positive ones', () => {
    const limits = {
      artifact_count: 64,
      artifact_bytes: 4_194_304,
      total_artifact_bytes: 16_777_216,
    };

    expect(parseWithSchema(agentResourceSchema, { ...agent, limits }).ok).toBe(true);

    for (const field of Object.keys(limits))
      expect(
        parseWithSchema(agentResourceSchema, { ...agent, limits: { ...limits, [field]: 0 } }).ok,
      ).toBe(false);
  });
});

describe('command request contract', () => {
  const base = { schema: COMMAND_REQUEST_SCHEMA_ID } as const;

  const requests: CommandRequest[] = [
    { ...base, command: 'project.init', name: 'Support' },
    {
      ...base,
      command: 'agent.import',
      source: 'request.curl',
      source_type: 'curl',
      as: agent.id,
      extraction: { result_pointer: '/answer' },
    },
    { ...base, command: 'test.dataset.attach', test_id: test.id, dataset_id: dataset.id },
  ];

  it.each(requests)('accepts the $command normalized request', (request) => {
    expect(parseWithSchema(commandRequestSchema, request).ok).toBe(true);
  });

  it('rejects unknown commands and command-specific extra fields', () => {
    expect(parseWithSchema(commandRequestSchema, { ...base, command: 'eval.add' }).ok).toBe(false);
    expect(
      parseWithSchema(commandRequestSchema, {
        ...base,
        command: 'test.remove',
        test_id: test.id,
        detach: true,
      }).ok,
    ).toBe(false);
  });

  it('accepts the complete tabular import policy and rejects unknown fields', () => {
    const request = {
      ...base,
      command: 'test.case.import',
      test_id: test.id,
      source: 'cases.jsonl',
      import: { format: 'jsonl' },
    };

    expect(parseWithSchema(commandRequestSchema, request).ok).toBe(true);
    expect(
      parseWithSchema(commandRequestSchema, {
        ...request,
        import: {
          format: 'csv',
          mapping: [
            { destination: 'input.question', source: 'prompt' },
            { destination: 'expected.answer', source: 'ideal' },
          ],
          parse_json: ['tags'],
          key: 'external_id',
          dedupe: 'key',
          on_conflict: 'update',
          sync: 'upsert',
        },
      }).ok,
    ).toBe(true);
    expect(
      parseWithSchema(commandRequestSchema, {
        ...request,
        import: { format: 'jsonl', destructive_replace: true },
      }).ok,
    ).toBe(false);
    expect(
      parseWithSchema(commandRequestSchema, {
        ...request,
        import: { mapping: [{ destination: 'unsupported', source: '/value' }] },
      }).ok,
    ).toBe(false);
  });

  it('accepts one strict cURL polling import and rejects ambiguous status URLs', () => {
    const request = {
      ...base,
      command: 'agent.import',
      source: 'request.curl',
      source_type: 'curl',
      as: 'polling-agent',
      header_env: { Authorization: 'ATTEST_API_TOKEN' },
      placeholders: [{ target_pointer: '/prompt', input_pointer: '/question' }],
      extraction: { result_pointer: '/answer', error_pointer: '/error' },
      polling: {
        idempotency_header: 'Idempotency-Key',
        job_id_pointer: '/job_id',
        status_url_template: 'https://api.example.test/jobs/{{job_id}}',
        status_pointer: '/status',
        success_values: ['done'],
        failure_values: ['failed'],
        minimum_interval_ms: 100,
        maximum_interval_ms: 1_000,
      },
      timeouts: { connect_ms: 2_000, attempt_ms: 60_000 },
      retry: { retries: 2, backoff: { kind: 'fixed', delay_ms: 100 } },
      limits: { request_bytes: 10_000, response_bytes: 20_000 },
    };

    expect(parseWithSchema(commandRequestSchema, request).ok).toBe(true);
    expect(
      parseWithSchema(commandRequestSchema, {
        ...request,
        polling: { ...request.polling, status_url_pointer: '/url' },
      }).ok,
    ).toBe(false);
    expect(
      parseWithSchema(commandRequestSchema, {
        ...request,
        polling: { ...request.polling, minimum_interval_ms: 2_000 },
      }).ok,
    ).toBe(false);
  });

  it('limits dataset add requests to empty metadata without import provenance', () => {
    const request = {
      ...base,
      command: 'test.dataset.add',
      test_id: test.id,
      dataset: emptyDataset,
    };

    expect(parseWithSchema(commandRequestSchema, request).ok).toBe(true);
    expect(
      parseWithSchema(commandRequestSchema, {
        ...request,
        dataset: { ...emptyDataset, case_count: 1 },
      }).ok,
    ).toBe(false);
    expect(
      parseWithSchema(commandRequestSchema, {
        ...request,
        dataset: {
          ...emptyDataset,
          provenance: {
            source_type: 'csv',
            mapping: [{ source: 'prompt', destination: 'input' }],
            imported_at: '2026-08-08T00:00:00.000Z',
            source_content_hash: contentHash,
            counts: { read: 0, inserted: 0, updated: 0, skipped: 0 },
          },
        },
      }).ok,
    ).toBe(false);
    expect(parseWithSchema(datasetResourceSchema, dataset).ok).toBe(true);
  });
});

it('accepts JSON story inputs and requires exactly one input source per unique turn', () => {
  const authored = { id: 'paint', input: { color: 'blue' } };
  const generated = { id: 'retry', generate: 'Ask again', expected: null };
  const first = { id: 'box', input: null, story: { turns: [authored, generated] } };
  expect(parseWithSchema(testCaseSchema, first).ok).toBe(true);

  for (const turns of [
    [],
    [authored, authored],
    [{ ...authored, id: 'first' }],
    [{ ...authored, id: ' ' }],
    [{ ...authored, generate: 'Ask again' }],
    [{ id: 'missing' }],
    [{ ...generated, generate: '  ' }],
    [{ ...generated, model: 'openai/model' }],
  ])
    expect(parseWithSchema(testCaseSchema, { ...first, story: { turns } }).ok).toBe(false);

  const old = parseWithSchema(testCaseSchema, { ...first, story: { edits: [authored] } });
  expect(old.ok).toBe(false);

  if (old.ok) throw new Error('Expected the legacy story to fail validation.');
  expect(old.error.issues.map(({ path }) => path)).toContainEqual(['story', 'edits']);
});

it('rejects malformed corrections in metric results', () => {
  expect(
    parseMetricResult({ score: 0, pass: false, corrections: [{ id: 'eta', instruction: ' ' }] }).ok,
  ).toBe(false);
  expect(
    parseMetricResult({
      score: 0,
      pass: false,
      corrections: [{ id: 'eta', instruction: 'Ask for a date.' }],
    }).ok,
  ).toBe(true);
});

describe('comparison sources', () => {
  it('requires exactly one source and keeps tool matchers literal-only', () => {
    for (const operator of ['equals', 'contains']) {
      expect(
        parseWithSchema(assertionCheckSchema, {
          [operator]: { path: '$.output', value_from: '$.expected' },
        }).ok,
      ).toBe(true);
      expect(parseWithSchema(assertionCheckSchema, { [operator]: { path: '$.output' } }).ok).toBe(
        false,
      );
      expect(
        parseWithSchema(assertionCheckSchema, {
          [operator]: { path: '$.output', value: null, value_from: '$.expected' },
        }).ok,
      ).toBe(false);
      expect(
        parseWithSchema(assertionCheckSchema, {
          tool_calls: { arguments: [{ [operator]: { path: '$.x', value_from: '$.expected' } }] },
        }).ok,
      ).toBe(false);
    }
  });
});

it('refuses a control character in every name a terminal can print', () => {
  const resources = [
    [agentResourceSchema, agent],
    [testResourceSchema, test],
    [metricResourceSchema, metric],
    [datasetResourceSchema, dataset],
    [projectManifestSchema, project],
  ] as const;

  for (const [schema, resource] of resources) {
    expect(parseWithSchema(schema, { ...resource, name: 'Größe 日本語 🎉' }).ok).toBe(true);

    for (const name of ['a\u001b]0;PWNED\u0007', 'a\nResult: PASS', 'a\u009b2J'])
      expect(parseWithSchema(schema, { ...resource, name }).ok).toBe(false);
  }
});
