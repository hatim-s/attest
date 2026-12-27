import type { EvalTerminalFailureFactory } from '@attest/runtime';
import * as Deferred from 'effect/Deferred';
import * as Fiber from 'effect/Fiber';
import * as Cause from 'effect/Cause';
import * as Context from 'effect/Context';
import {
  EvalApplication,
  EvalApplicationCompletion,
} from '../../commands/eval/eval-application.js';
import { applicationStore } from '../../commands/eval/eval-application-store.js';
import { evalApplicationFixture, openSharedEvalApplication } from './eval-application-fixture.js';
import { withEvalApplication } from '../../commands/eval/eval-application.js';
import { valueFromExit } from '../../internal/effect-exit.js';
import { currentProcessOwner, type ProcessOwner } from '../../internal/process-presence.js';
import * as Effect from 'effect/Effect';
import { rmSync } from 'node:fs';
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  parseWithSchemaSync,
  AGENT_RESOURCE_SCHEMA_ID,
  CLI_RESULT_SCHEMA_ID,
  COMMAND_REQUEST_SCHEMA_ID,
  EVAL_RUN_SCHEMA_ID,
  METRIC_RESOURCE_SCHEMA_ID,
  TEST_RESOURCE_SCHEMA_ID,
  evalFinalResultDataSchema,
  evalRunRequestSchema,
  evalRunSchema,
  type EvalEvent,
  type EvalRunRequest,
  type EvalFinalResultData,
  type MetricResource,
  type TestCase,
  type TestResource,
} from '@attest/contracts';
import { diffRuns, StoreError } from '@attest/core';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { resolveEvalRun } from '../../commands/eval/eval-resolver.js';
import { candidateFromLoadedProject } from '../../commands/project/load-command-project.js';
import { runProjectInitCommand } from '../../commands/project/project-init-command.js';
import { REDACTED } from '@attest/executor/invoke';
import { loadProject } from '../../project/project-loader/index.js';
import { applyProjectMutation } from '../../project/transaction/transactional-writer.js';
import { openTestStore as openStore, run as executeB2 } from '../../store/_tests_/b1-fixture.js';
import { cancelConfiguration } from '../cancel-configuration.js';
import { runConfiguration } from '../run-configuration.js';

type EvalProjectOptions = {
  /** Replaces the default agent, which echoes its input. */
  agentSource?: string;
  metrics?: MetricResource[];
  tests?: TestResource[];
};

type EvalOutcome = {
  events: EvalEvent[];
  final: EvalFinalResultData;
  runId: string;
};

const ECHO_AGENT = [
  "let source = '';",
  "process.stdin.setEncoding('utf8');",
  'for await (const chunk of process.stdin) source += chunk;',
  'const request = JSON.parse(source);',
  "process.stdout.write(JSON.stringify({ protocol: 'attest.agent-invocation', output: request.input }));",
].join('\n');

const temporaryDirectories: string[] = [];

const originalMetricSecret = process.env.ATTEST_EVAL_METRIC_SECRET;

const temporaryDirectory = async (prefix: string): Promise<string> => {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);

  return directory;
};

/** An agent that records that it ran, so pre-flight failures can prove it never started. */
const markerAgent = (markerPath: string): string =>
  [
    "import { writeFileSync } from 'node:fs';",
    `writeFileSync(${JSON.stringify(markerPath)}, 'invoked');`,
    "process.stdout.write(JSON.stringify({ protocol: 'attest.agent-invocation', output: 'Paris' }));",
  ].join('\n');

const testResource = (id: string, metricId: string, cases: TestCase[]): TestResource => ({
  schema: TEST_RESOURCE_SCHEMA_ID,
  id,
  name: id,
  agent_id: 'support',
  cases,
  datasets: [],
  metrics: [{ metric_id: metricId }],
});

/** Builds the failure envelope the CLI would build, from contract schemas only. */
const terminalFailure: EvalTerminalFailureFactory = (code, message) =>
  parseWithSchemaSync(evalFinalResultDataSchema, {
    exit_code: code === 'cancelled' ? 130 : 4,
    result: {
      schema: CLI_RESULT_SCHEMA_ID,
      ok: false,
      command: 'eval.run',
      error: { code, message, retryable: true },
    },
  });

/**
 * Creates a project with a `support` agent, an `exact` metric expecting "Paris", and a `smoke`
 * test with one `capital` case, plus any extra metrics and tests.
 */
const createEvalProject = async (options: EvalProjectOptions = {}): Promise<string> => {
  const root = await temporaryDirectory('attest-run-configuration-');
  await Effect.runPromiseExit(
    runProjectInitCommand({
      directory: '.',
      interactive: false,
      name: 'Eval integration',
      readStdin: () => Promise.resolve(''),
      // The registry rejects symlinked ancestors, and macOS `tmpdir()` sits behind `/var`.
      registryPath: join(
        await realpath(await temporaryDirectory('attest-registry-')),
        'projects.json',
      ),
      workingDirectory: root,
    }),
  ).then(valueFromExit);
  await writeFile(join(root, 'agent.mjs'), options.agentSource ?? ECHO_AGENT);

  let candidate = candidateFromLoadedProject(
    await Effect.runPromiseExit(loadProject({ project: root })).then((exit) => valueFromExit(exit)),
  );

  candidate = {
    ...candidate,
    agents: [
      ...candidate.agents,
      {
        schema: AGENT_RESOURCE_SCHEMA_ID,
        id: 'support',
        name: 'support',
        transport: {
          kind: 'native_cli',
          lifecycle: 'per_case',
          argv: [process.execPath, './agent.mjs'],
        },
      },
    ],
  };
  candidate = {
    ...candidate,
    metrics: [
      ...candidate.metrics,
      {
        schema: METRIC_RESOURCE_SCHEMA_ID,
        id: 'exact',
        name: 'exact',
        definition: {
          kind: 'assertion',
          assertions: [{ equals: { path: '$.output', value: 'Paris' } }],
        },
      },
      ...(options.metrics ?? []),
    ],
  };
  candidate = {
    ...candidate,
    tests: [
      ...candidate.tests,
      testResource('smoke', 'exact', [{ id: 'capital', input: 'Paris' }]),
      ...(options.tests ?? []),
    ],
  };
  await Effect.runPromiseExit(applyProjectMutation({ candidate, projectRoot: root })).then((exit) =>
    valueFromExit(exit),
  );

  return root;
};

/** Builds the eval run operation for one selection; callers choose which application runs it. */
const evalRun = (
  root: string,
  selection: Partial<EvalRunRequest>,
  overrides: Partial<Parameters<typeof runConfiguration>[1]> = {},
) =>
  runConfiguration(
    parseWithSchemaSync(evalRunRequestSchema, {
      schema: COMMAND_REQUEST_SCHEMA_ID,
      command: 'eval.run',
      ...selection,
    }),
    {
      argv: ['eval', 'run'],
      signal: new AbortController().signal,
      terminalFailure,
      workingDirectory: root,
      ...overrides,
    },
  );

const startEval = async (
  root: string,
  selection: Partial<EvalRunRequest>,
): Promise<AsyncIterable<EvalEvent>> => evalApplicationFixture(evalRun(root, selection));

/** Drains an eval stream and returns its run id and final result. */
const collectEval = async (source: AsyncIterable<EvalEvent>): Promise<EvalOutcome> => {
  const events: EvalEvent[] = [];

  for await (const event of source) events.push(event);
  const started = events[0];
  const final = events.at(-1);

  if (started?.event !== 'run_started') throw new Error('Expected run_started first.');

  if (final?.event !== 'result') throw new Error('Expected a final result event.');

  return { events, final: final.data, runId: started.data.run_id };
};

const runEval = async (root: string, selection: Partial<EvalRunRequest>): Promise<EvalOutcome> =>
  collectEval(await startEval(root, selection));

afterEach(async () => {
  if (originalMetricSecret === undefined) delete process.env.ATTEST_EVAL_METRIC_SECRET;
  else process.env.ATTEST_EVAL_METRIC_SECRET = originalMetricSecret;
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })),
  );
});

describe('runConfiguration', () => {
  it('runs a different agent against the same case without editing the project', async () => {
    const root = await createEvalProject();
    await writeFile(join(root, 'alternate.mjs'), ECHO_AGENT.replace('request.input', "'London'"));
    const loaded = await Effect.runPromiseExit(loadProject({ project: root })).then(valueFromExit);
    const [original] = loaded.agents;

    if (original === undefined || original.transport.kind !== 'native_cli')
      throw new Error('Expected a native fixture agent.');
    const candidate = candidateFromLoadedProject(loaded);
    await Effect.runPromiseExit(
      applyProjectMutation({
        projectRoot: root,
        candidate: {
          ...candidate,
          tests: candidate.tests.map((test) => ({ ...test, turn_writer: { agent_id: 'writer' } })),
          agents: [
            ...candidate.agents,
            { ...original, id: 'writer' },
            {
              ...original,
              id: 'alternate',
              transport: { ...original.transport, argv: [process.execPath, './alternate.mjs'] },
            },
          ],
        },
      }),
    ).then(valueFromExit);

    const authoredPaths = (
      await readdir(join(root, 'attest'), { recursive: true, withFileTypes: true })
    )
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name));

    const paths = [join(root, 'attest.project.json'), ...authoredPaths];
    const before = await Promise.all(paths.map((path) => readFile(path)));
    const base = await runEval(root, { test_ids: ['smoke'] });

    const override = await runEval(root, {
      test_ids: ['smoke'],
      agent_id: 'alternate',
      baseline_run_id: base.runId,
    });

    expect(base.final).toMatchObject({
      exit_code: 0,
      result: { result: { agent_ids: ['support'] } },
    });
    expect(override.final).toMatchObject({
      exit_code: 1,
      result: { result: { agent_ids: ['alternate'], baseline_run_id: base.runId } },
    });
    expect(await Promise.all(paths.map((path) => readFile(path)))).toEqual(before);

    const store = await openStore(join(root, '.attest', 'runs.db'));

    try {
      const record = await executeB2(store.runs.getRun(override.runId));
      const persisted = parseWithSchemaSync(evalRunSchema, JSON.parse(record.configJson));
      expect(persisted.snapshot.agent_id).toBe('alternate');
      expect(persisted.snapshot.resource_hashes.agents.map(({ id }) => id)).toEqual([
        'alternate',
        'writer',
      ]);
      expect(record.labels?.agent_ids).toBe('alternate');
      const diff = await executeB2(diffRuns(store.runs, base.runId, override.runId));
      expect(diff.transitions).toMatchObject([
        { suiteName: 'smoke', caseId: 'capital', kind: 'regressed' },
      ]);
    } finally {
      await store.close();
    }
  });

  it('rejects an unknown override before creating a run and lists available agents', async () => {
    const root = await createEvalProject();
    await expect(
      startEval(root, { test_ids: ['smoke'], agent_id: 'missing' }),
    ).rejects.toMatchObject({
      code: 'resource_not_found',
      details: { available_ids: ['support'] },
    });
    await expect(access(join(root, '.attest', 'runs.db'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('treats unselected tests as coverage differences when every case in the selected test runs', async () => {
    const root = await createEvalProject({
      tests: [testResource('other', 'exact', [{ id: 'other-case', input: 'Paris' }])],
    });

    const all = await runEval(root, { all: true });
    const smoke = await runEval(root, { test_ids: ['smoke'] });

    const store = await openStore(join(root, '.attest', 'runs.db'));

    try {
      const diff = await executeB2(diffRuns(store.runs, all.runId, smoke.runId));
      expect(diff.summary.coverage).toEqual({
        sharedCases: 1,
        baseOnlyCases: 1,
        candidateOnlyCases: 0,
      });
      expect(diff.summary.counts.removed).toBe(0);
      expect(diff.transitions).toHaveLength(1);
    } finally {
      await store.close();
    }
  });

  it('executes and persists only sampled folder/tag matches and compares their shared baseline cases', async () => {
    // Each case launches a real agent process. Twelve cases still exercise filtering and sampling.
    const sampled = Array.from({ length: 12 }, (_, index): TestCase => ({
      id: `sample-${index}`,
      input: 'Paris',
      params: { index },
      tags: [index % 2 === 0 ? 'smoke' : 'slow'],
      folder: 'billing/refunds',
    }));

    const root = await createEvalProject();

    const loaded = await Effect.runPromiseExit(loadProject({ project: root })).then((exit) =>
      valueFromExit(exit),
    );

    let candidate = candidateFromLoadedProject(loaded);
    candidate = {
      ...candidate,
      tests: candidate.tests.map((entry, index) =>
        index === 0
          ? { ...candidate.tests[0]!, cases: [...candidate.tests[0]!.cases, ...sampled] }
          : entry,
      ),
    };
    await Effect.runPromiseExit(applyProjectMutation({ candidate, projectRoot: root })).then(
      (exit) => valueFromExit(exit),
    );

    const baseline = await runEval(root, { test_ids: ['smoke'] });

    const selected = await runEval(root, {
      test_ids: ['smoke'],
      folders: ['billing'],
      tags: ['smoke'],
      sample: { count: 3, seed: 'integration' },
      baseline_run_id: baseline.runId,
    });

    const started = selected.events[0];

    if (started?.event !== 'run_started') throw new Error('Expected sampled run start.');
    expect(started.data.selection).toMatchObject({
      available_cases: 13,
      matched_cases: 6,
      selected_cases: 3,
    });
    expect(selected.events.filter((event) => event.event === 'case_started')).toHaveLength(3);
    expect(selected.final).toMatchObject({
      result: { result: { selection: started.data.selection, summary: { total_cases: 3 } } },
    });

    const store = await openStore(join(root, '.attest', 'runs.db'));

    try {
      const stored = await executeB2(store.runs.getRunWithCases(selected.runId));

      const snapshot = parseWithSchemaSync(
        evalRunSchema,
        JSON.parse(stored.run.configJson),
      ).snapshot;

      expect(stored.cases).toHaveLength(3);
      expect(snapshot.selected_cases.map(({ case_id }) => case_id).sort()).toEqual(
        stored.cases.map(({ caseId }) => caseId).sort(),
      );
      expect(
        stored.cases.every(({ caseId }) => Number(caseId.replace('sample-', '')) % 2 === 0),
      ).toBe(true);
      const diff = await executeB2(diffRuns(store.runs, baseline.runId, selected.runId));
      expect(diff.summary.coverage).toEqual({
        sharedCases: 3,
        baseOnlyCases: 10,
        candidateOnlyCases: 0,
      });
      expect(diff.summary.counts.removed).toBe(0);
      expect(diff.transitions).toHaveLength(3);
    } finally {
      await store.close();
    }
  }, 30_000);

  it.each(['before_run', 'after_run'] as const)(
    'persists the failure of a %s hook with its redacted stderr',
    async (phase) => {
      const root = await createEvalProject();
      const secret = 'private-test-hook-credential';
      const script = 'fail-run-hook.mjs';
      await writeFile(
        join(root, script),
        `process.stderr.write("hook says: cannot reach staging db ${secret}"); process.exit(7);\n`,
      );

      const project = await Effect.runPromiseExit(loadProject({ project: root })).then(
        valueFromExit,
      );

      const candidate = candidateFromLoadedProject(project);

      const configured = {
        ...candidate,
        project: {
          ...candidate.project,
          defaults: {
            ...candidate.project.defaults,
            eval: { hooks: { [phase]: { argv: [process.execPath, `./${script}`] } } },
          },
        },
      };

      await Effect.runPromiseExit(
        applyProjectMutation({ candidate: configured, projectRoot: root }),
      ).then(valueFromExit);

      let hooked: Awaited<ReturnType<typeof runEval>>;
      vi.stubEnv('ATTEST_TEST_HOOK_TOKEN', secret);

      try {
        hooked = await runEval(root, { test_ids: ['smoke'] });
      } finally {
        vi.unstubAllEnvs();
      }

      const message = `Eval ${phase} hook exited with code 7. Stderr: hook says: cannot reach staging db [REDACTED]`;
      expect(hooked.final).toMatchObject({
        exit_code: 4,
        result: { error: { code: 'run_failed', message } },
      });
      const store = await openStore(join(root, '.attest', 'runs.db'));

      try {
        const run = await executeB2(store.runs.getRun(hooked.runId));
        expect(run).toMatchObject({ status: 'failed', reason: { code: 'hook_failed', message } });
        expect(run.summary?.totalCases).toBe(phase === 'before_run' ? 0 : 1);
      } finally {
        await store.close();
      }
    },
    30_000,
  );

  it('reports a passing case whose after_case hook failed as an error in the result, stored summary and diff', async () => {
    const root = await createEvalProject();
    const baseline = await runEval(root, { test_ids: ['smoke'] });
    await writeFile(join(root, 'fail-after-case.mjs'), 'process.exit(7);\n');

    let candidate = candidateFromLoadedProject(
      await Effect.runPromiseExit(loadProject({ project: root })).then((exit) =>
        valueFromExit(exit),
      ),
    );

    candidate = {
      ...candidate,
      project: {
        ...candidate.project,
        defaults: {
          ...candidate.project.defaults,
          eval: { hooks: { after_case: { argv: [process.execPath, './fail-after-case.mjs'] } } },
        },
      },
    };
    await Effect.runPromiseExit(applyProjectMutation({ candidate, projectRoot: root })).then(
      (exit) => valueFromExit(exit),
    );

    const hooked = await runEval(root, { test_ids: ['smoke'] });
    expect(hooked.events.find(({ event }) => event === 'case_completed')?.data).toMatchObject({
      outcome: 'completed',
      verdict: 'error',
    });
    expect(hooked.events.find(({ event }) => event === 'run_completed')?.data).toMatchObject({
      summary: { passed_cases: 0, error_cases: 1 },
    });

    const store = await openStore(join(root, '.attest', 'runs.db'));

    try {
      expect((await executeB2(store.runs.getRun(hooked.runId))).summary).toMatchObject({
        passedCases: 0,
        errorCases: 1,
      });
      expect((await executeB2(store.runs.listCaseSummaries(hooked.runId))).items).toMatchObject([
        { caseId: 'capital', outcome: 'completed', verdict: 'error' },
      ]);
      expect(
        (await executeB2(diffRuns(store.runs, baseline.runId, hooked.runId))).transitions,
      ).toMatchObject([
        { caseId: 'capital', baseVerdict: 'pass', candidateVerdict: 'error', kind: 'regressed' },
      ]);
    } finally {
      await store.close();
    }
  }, 30_000);

  it('refuses a hook command that carries a credential before anything runs', async () => {
    const root = await createEvalProject();
    const loaded = valueFromExit(await Effect.runPromiseExit(loadProject({ project: root })));
    const before_run = { argv: ['node', './secret-hooks/a.mjs', '--token', 'FAKE'] };

    const project: typeof loaded = {
      ...loaded,
      project: { ...loaded.project, defaults: { eval: { hooks: { before_run } } } },
    };

    const request = parseWithSchemaSync(evalRunRequestSchema, {
      schema: COMMAND_REQUEST_SCHEMA_ID,
      command: 'eval.run',
      test_ids: ['smoke'],
    });

    await expect(
      Effect.runPromiseExit(resolveEvalRun(project, request, { argv: [] })).then(valueFromExit),
    ).rejects.toMatchObject({
      message: 'Hook argv cannot contain credential-like literals.',
      path: '/defaults/eval/hooks/before_run/argv/3',
    });
  }, 30_000);

  it('runs through resolver, engine, runner, store, baseline, and JUnit', async () => {
    const root = await createEvalProject();
    const junitPath = join(root, 'artifacts', 'first.xml');
    const first = await runEval(root, { test_ids: ['smoke'], junit_path: junitPath });
    expect(first.final).toMatchObject({
      exit_code: 0,
      result: {
        ok: true,
        result: {
          status: 'completed',
          summary: {
            total_cases: 1,
            passed_cases: 1,
            failed_cases: 0,
            error_cases: 0,
            metric_error_count: 0,
          },
          verdict: 'pass',
        },
      },
    });
    const junit = await readFile(junitPath, 'utf8');
    expect(junit).toContain('<testsuite name="smoke" tests="1"');
    expect(junit).not.toMatch(/\n\n$/u);

    const second = await runEval(root, { test_ids: ['smoke'], baseline_run_id: 'latest' });
    expect(second.final).toMatchObject({
      exit_code: 0,
      result: { result: { baseline_run_id: first.runId } },
    });

    const cancelled = await Effect.runPromiseExit(
      withEvalApplication(
        cancelConfiguration(
          {
            schema: COMMAND_REQUEST_SCHEMA_ID,
            command: 'eval.cancel',
            run_id: 'latest',
          },
          { workingDirectory: root },
        ),
      ),
    ).then(valueFromExit);

    expect(cancelled).toMatchObject({ runId: second.runId, status: 'already_terminal' });

    const store = await openStore(join(root, '.attest', 'runs.db'));

    try {
      const firstRun = await executeB2(store.runs.getRun(first.runId));
      const persistedEval = parseWithSchemaSync(evalRunSchema, JSON.parse(firstRun.configJson));
      expect(firstRun).toMatchObject({
        status: 'completed',
        schemaId: EVAL_RUN_SCHEMA_ID,
        configHash: persistedEval.snapshot_hash,
        labels: { kind: 'eval', snapshot_hash: persistedEval.snapshot_hash },
      });
      expect(persistedEval).toMatchObject({
        run_id: firstRun.id,
        created_at: firstRun.createdAt,
        effective_command: { request: { command: 'eval.run', test_ids: ['smoke'] } },
      });
      expect((await executeB2(store.runs.getRun(second.runId))).status).toBe('completed');
      expect((await executeB2(store.runs.getRunWithCases(firstRun.id))).cases).toMatchObject([
        {
          suiteName: 'smoke',
          caseId: 'capital',
          outcome: 'completed',
          metrics: [{ metricName: 'exact', status: 'evaluated', pass: true, score: 1 }],
        },
      ]);
    } finally {
      await store.close();
    }

    expect(await readdir(join(root, '.attest', 'eval-runs'))).toEqual([]);
  }, 15_000);

  it('writes a typed JUnit path from the working folder, outside the project too', async () => {
    const root = await createEvalProject();
    const outside = await temporaryDirectory('attest-junit-outside-');

    const outcome = await collectEval(
      await evalApplicationFixture(
        evalRun(
          root,
          { test_ids: ['smoke'], junit_path: 'ci/smoke.xml' },
          { junitPathOrigin: 'flag', project: root, workingDirectory: outside },
        ),
      ),
    );

    expect(outcome.final.exit_code).toBe(0);
    expect(await readdir(join(outside, 'ci'))).toEqual(['smoke.xml']);
  });

  it('keeps a JUnit path from a request file inside the project before any agent call', async () => {
    const outside = await temporaryDirectory('attest-junit-outside-');
    const markerPath = join(outside, 'agent-invoked');
    const root = await createEvalProject({ agentSource: markerAgent(markerPath) });
    await symlink(outside, join(root, 'linked'));

    for (const path of ['../smoke.xml', join(outside, 'smoke.xml')]) {
      await expect(
        startEval(root, { test_ids: ['smoke'], junit_path: path }),
      ).rejects.toMatchObject({
        code: 'output_path_invalid',
        message: `The JUnit path ${path} has to be inside the project folder, because it comes from a file.`,
        hint: 'Write a path such as artifacts/smoke.xml. To write anywhere else, pass --junit <path> on the command line.',
        path: '/junit_path',
      });
    }

    await expect(
      startEval(root, { test_ids: ['smoke'], junit_path: 'linked/smoke.xml' }),
    ).rejects.toMatchObject({ code: 'output_path_invalid', path: '/junit_path' });
    expect(await readdir(outside)).toEqual([]);
  });

  it.each(['flag', 'file'] as const)(
    'refuses to write JUnit over a file of the project when a %s names it',
    async (junitPathOrigin) => {
      const root = await createEvalProject();
      const manifest = await readFile(join(root, 'attest.project.json'), 'utf8');

      for (const path of [
        'attest.project.json',
        'ATTEST.PROJECT.JSON',
        'attest/tests/smoke.json',
        '.attest/runs.db',
      ]) {
        await expect(
          evalApplicationFixture(
            evalRun(
              root,
              { test_ids: ['smoke'], junit_path: path },
              { junitPathOrigin, project: root, workingDirectory: root },
            ),
          ),
        ).rejects.toMatchObject({
          code: 'output_path_invalid',
          hint:
            'Pass a path outside attest.project.json, attest, .attest, such as artifacts/' +
            path.split('/').at(-1) +
            '.',
        });
      }

      expect(await readFile(join(root, 'attest.project.json'), 'utf8')).toBe(manifest);
    },
  );

  describe('cancelling the newest run', () => {
    const elsewhere = { hostname: 'another-computer', pid: 4_000_001 };

    /** Stores two running evals, oldest first, each registered to an owner. */
    const startTwoRuns = async (owners: readonly [ProcessOwner, ProcessOwner]) => {
      const root = await createEvalProject();
      const store = await openStore(join(root, '.attest', 'runs.db'));
      onTestFinished(() => store.close());
      const registry = join(root, '.attest', 'eval-runs');
      await mkdir(registry);
      const ids = ['01ARZ3NDEKTSV4RRFFQ69G5FA1', '01ARZ3NDEKTSV4RRFFQ69G5FA2'] as const;

      for (const [index, id] of ids.entries()) {
        await executeB2(
          store.runs.createRun(
            { schemaId: 'attest.project', configHash: 'hash', configJson: '{}' },
            { id, createdAt: `2026-12-27T10:00:0${index}.000Z` },
          ),
        );
        await writeFile(
          join(registry, `${id}.json`),
          JSON.stringify({ ...owners[index], run_id: id, token: `token-${index}` }),
        );
      }

      const statuses = () =>
        Promise.all(ids.map(async (id) => (await executeB2(store.runs.getRun(id))).status));

      const cancelLatest = (force?: boolean) =>
        Effect.runPromiseExit(
          withEvalApplication(
            cancelConfiguration(
              {
                schema: COMMAND_REQUEST_SCHEMA_ID,
                command: 'eval.cancel',
                run_id: 'latest',
                force,
              },
              { workingDirectory: root },
            ),
          ),
        ).then(valueFromExit);

      return { cancelLatest, ids, registry, root, statuses };
    };

    it('marks one run failed with force, because the caller knows one owner', async () => {
      const { cancelLatest, ids, statuses } = await startTwoRuns([elsewhere, elsewhere]);

      expect(await cancelLatest(true)).toMatchObject({ runId: ids[1], status: 'interrupted' });
      expect(await statuses()).toEqual(['running', 'failed']);
    });

    it('leaves the older run alone when the newest one ends by itself', async () => {
      // Linux also compares the boot and the process namespace, so the owner has to be from here.
      const ending = { ...(await executeB2(currentProcessOwner())), pid: 4_000_002 };

      const { cancelLatest, ids, registry, root, statuses } = await startTwoRuns([
        elsewhere,
        ending,
      ]);

      const realKill = process.kill.bind(process);

      // Looking for the owner is the first step after the run was chosen, so the run ends there.
      const kill = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
        if (pid !== ending.pid) return realKill(pid, signal);
        const driver = new DatabaseSync(join(root, '.attest', 'runs.db'));
        driver
          .prepare("UPDATE runs SET status = 'completed', finished_at = created_at WHERE id = ?")
          .run(ids[1]);
        driver.close();
        rmSync(join(registry, `${ids[1]}.json`), { force: true });

        return realKill(pid, signal);
      });

      onTestFinished(() => kill.mockRestore());

      expect(await cancelLatest()).toMatchObject({ runId: ids[1], status: 'already_terminal' });
      expect(await statuses()).toEqual(['running', 'completed']);
    });
  });

  it('replaces an earlier JUnit file and no other file', async () => {
    const root = await createEvalProject();
    const junit = join(root, 'junit.xml');
    const agent = join(root, 'agent-copy.mjs');

    const start = (path: string) =>
      evalApplicationFixture(
        evalRun(
          root,
          { test_ids: ['smoke'], junit_path: path },
          { junitPathOrigin: 'flag', project: root, workingDirectory: root },
        ),
      );

    await writeFile(junit, '<!-- old --><testsuite name="old"/>');
    await writeFile(agent, 'console.log("the code of the agent");');
    await collectEval(await start('junit.xml'));
    expect(await readFile(junit, 'utf8')).toContain('<testsuite name="smoke"');

    await expect(start('agent-copy.mjs')).rejects.toMatchObject({
      code: 'output_path_invalid',
      message: `The file at ${agent} is not a JUnit file, so Attest does not replace it.`,
      path: '--junit',
    });
    expect(await readFile(agent, 'utf8')).toBe('console.log("the code of the agent");');
  });

  it('keeps successful run events when releasing the store fails', async () => {
    const root = await createEvalProject();

    const source = await evalApplicationFixture(
      Effect.gen(function* () {
        const { owner } = yield* EvalApplication;
        yield* owner.register(
          Effect.fail(new StoreError('WRITE_FAILED', 'Injected store close failure.')),
        );

        return yield* evalRun(root, { test_ids: ['smoke'] });
      }),
    );

    const events: EvalEvent[] = [];

    const drained = (async () => {
      for await (const event of source) events.push(event);
    })();

    await expect(drained).resolves.toBeUndefined();
    expect(events.at(-1)).toMatchObject({
      event: 'result',
      data: { exit_code: 0, result: { ok: true } },
    });
  }, 15_000);

  it.each(['01ARZ3NDEKTSV4RRFFQ69G5FAA', 'latest'])(
    'rejects the missing baseline %s before agent, run-store, or registry side effects',
    async (baseline) => {
      const root = await temporaryDirectory('attest-run-configuration-marker-');
      const markerPath = join(root, 'agent-invoked');
      const project = await createEvalProject({ agentSource: markerAgent(markerPath) });

      await expect(
        startEval(project, { test_ids: ['smoke'], baseline_run_id: baseline }),
      ).rejects.toMatchObject({ code: 'resource_not_found' });
      await expect(access(markerPath)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(access(join(project, '.attest', 'runs.db'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await expect(access(join(project, '.attest', 'eval-runs'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    },
  );

  it('rejects a symlinked eval storage boundary before agent or outside-project writes', async () => {
    const outside = await temporaryDirectory('attest-eval-storage-outside-');
    const markerPath = join(outside, 'agent-invoked');
    const root = await createEvalProject({ agentSource: markerAgent(markerPath) });
    await rm(join(root, '.attest'), { force: true, recursive: true });
    await symlink(outside, join(root, '.attest'));

    await expect(startEval(root, { test_ids: ['smoke'] })).rejects.toMatchObject({
      code: 'project_invalid',
      details: { file: '.attest/project.lock' },
    });
    expect(await readdir(outside)).toEqual([]);
  });

  it('redacts executable metric secrets from results and persisted evidence', async () => {
    const secret = 'eval-metric-secret-must-never-persist';
    process.env.ATTEST_EVAL_METRIC_SECRET = secret;

    const secretMetric = (mode: 'pass' | 'error'): MetricResource => ({
      schema: METRIC_RESOURCE_SCHEMA_ID,
      id: `secret-${mode}`,
      name: `secret-${mode}`,
      definition: {
        kind: 'exec',
        argv: [process.execPath, './metric.mjs', mode],
        env: { METRIC_SECRET: { from_env: 'ATTEST_EVAL_METRIC_SECRET' } },
      },
    });

    const root = await createEvalProject({
      metrics: [secretMetric('pass'), secretMetric('error')],
      tests: (['pass', 'error'] as const).map((mode) =>
        testResource(`secret-${mode}`, `secret-${mode}`, [
          { id: `secret-${mode}`, input: 'Paris' },
        ]),
      ),
    });

    await writeFile(
      join(root, 'metric.mjs'),
      [
        "let source = '';",
        "process.stdin.setEncoding('utf8');",
        'for await (const chunk of process.stdin) source += chunk;',
        'JSON.parse(source);',
        "if (process.argv[2] === 'error') {",
        '  process.stderr.write(`useful stderr: ${process.env.METRIC_SECRET}: retry context`);',
        '  process.exitCode = 7;',
        '} else {',
        '  process.stdout.write(JSON.stringify({',
        '    score: 1,',
        '    pass: true,',
        '    rationale: `useful rationale: ${process.env.METRIC_SECRET}` ,',
        "    details: { context: 'retained', nested: `prefix ${process.env.METRIC_SECRET} suffix` },",
        '  }));',
        '}',
      ].join('\n'),
    );

    const passed = await runEval(root, { test_ids: ['secret-pass'] });
    const failed = await runEval(root, { test_ids: ['secret-error'] });
    expect(passed.final.exit_code).toBe(0);
    expect(failed.final).toMatchObject({
      exit_code: 4,
      result: { error: { code: 'run_failed', retryable: true } },
    });
    expect(JSON.stringify([passed.events, failed.events])).not.toContain(secret);

    const store = await openStore(join(root, '.attest', 'runs.db'));

    try {
      const passedEvidence = JSON.stringify(
        (await executeB2(store.runs.getRunWithCases(passed.runId))).cases,
      );

      const failedEvidence = JSON.stringify(
        (await executeB2(store.runs.getRunWithCases(failed.runId))).cases,
      );

      expect(passedEvidence).toContain('retained');

      for (const evidence of [passedEvidence, failedEvidence]) {
        expect(evidence).not.toContain(secret);
        expect(evidence).toContain(REDACTED);
      }
    } finally {
      await store.close();
    }
  }, 20_000);

  it('cancels only the addressed run when two evals share one process', async () => {
    const root = await temporaryDirectory('attest-run-configuration-release-');
    const releasePath = join(root, 'release-agent');

    const project = await createEvalProject({
      agentSource: [
        "import { existsSync } from 'node:fs';",
        "let source = '';",
        "process.stdin.setEncoding('utf8');",
        'for await (const chunk of process.stdin) source += chunk;',
        'const request = JSON.parse(source);',
        `while (!existsSync(${JSON.stringify(releasePath)})) {`,
        '  await new Promise((resolve) => setTimeout(resolve, 10));',
        '}',
        "process.stdout.write(JSON.stringify({ protocol: 'attest.agent-invocation', output: request.input }));",
      ].join('\n'),
    });

    // Both runs and the cancel share one application, so the cancel finds the run's controller in
    // the same registry and aborts it before returning. A separate application would only publish
    // the request file, which the run polls every 25 ms, racing the release below.
    const application = await openSharedEvalApplication();
    const collections: Promise<unknown>[] = [];

    try {
      // runConfiguration returns only after the run is registered, so it is cancellable now.
      const first = collectEval(await application.run(evalRun(project, { test_ids: ['smoke'] })));
      collections.push(first);
      const second = collectEval(await application.run(evalRun(project, { test_ids: ['smoke'] })));
      collections.push(second);

      const [firstRunId] = (await readdir(join(project, '.attest', 'eval-runs')))
        .filter((file) => file.endsWith('.json') && !file.endsWith('.cancel.json'))
        .map((file) => file.slice(0, -'.json'.length))
        .sort();

      if (firstRunId === undefined) throw new Error('Expected a registered eval run.');

      await expect(
        application.run(
          cancelConfiguration(
            {
              schema: COMMAND_REQUEST_SCHEMA_ID,
              command: 'eval.cancel',
              run_id: firstRunId,
            },
            { workingDirectory: project },
          ),
        ),
      ).resolves.toMatchObject({ runId: firstRunId, status: 'cancellation_requested' });

      await writeFile(releasePath, 'release');
      const outcomes = await Promise.all([first, second]);
      const cancelled = outcomes.find(({ runId }) => runId === firstRunId);
      const completed = outcomes.find(({ runId }) => runId !== firstRunId);
      expect(cancelled?.final).toMatchObject({
        exit_code: 130,
        result: { ok: false, error: { code: 'cancelled', retryable: true } },
      });
      expect(completed?.final).toMatchObject({ exit_code: 0, result: { ok: true } });
    } finally {
      // A failed assertion must not leave agents waiting: close joins running evals, so release
      // them and drain both runs first, or the failure would surface as a test timeout.
      await writeFile(releasePath, 'release');
      await Promise.allSettled(collections);
      await application.close();
    }

    expect(await readdir(join(project, '.attest', 'eval-runs'))).toEqual([]);
  }, 15_000);
  it('retains cancellation ownership after failed durable finalization while closing its store', async () => {
    const root = await createEvalProject();
    const databasePath = join(root, '.attest', 'runs.db');
    const setup = await openStore(databasePath);
    await setup.close();
    const driver = new DatabaseSync(databasePath);

    try {
      driver.exec(
        "CREATE TRIGGER reject_finalization BEFORE UPDATE OF status ON runs BEGIN SELECT RAISE(ABORT, 'finalization fixture'); END",
      );
    } finally {
      driver.close();
    }

    const outcome = await runEval(root, { test_ids: ['smoke'] });
    expect(outcome.final.result.ok).toBe(false);
    expect(await readdir(join(root, '.attest', 'eval-runs'))).toContain(`${outcome.runId}.json`);
    expect((await readdir(root)).filter((name) => name.endsWith('.opening'))).toEqual([]);
    const store = await openStore(databasePath);

    try {
      await expect(executeB2(store.runs.getRun(outcome.runId))).resolves.toMatchObject({
        status: 'running',
      });
    } finally {
      await store.close();
    }
  }, 15_000);
});

it('keeps an eval alive after its action scope returns and joins it before database release', async () => {
  const root = await createEvalProject();
  let source: AsyncIterable<EvalEvent> | undefined;
  await Effect.runPromiseExit(
    withEvalApplication(
      Effect.gen(function* () {
        const first = yield* applicationStore(root);
        expect(yield* applicationStore(root)).toBe(first);
        source = yield* Effect.scoped(
          runConfiguration(
            parseWithSchemaSync(evalRunRequestSchema, {
              schema: COMMAND_REQUEST_SCHEMA_ID,
              command: 'eval.run',
              all: true,
            }),
            {
              argv: ['eval', 'run'],
              signal: new AbortController().signal,
              terminalFailure,
              workingDirectory: root,
            },
          ),
        );
        // The action returns without consuming progress. The application still owns the run.
      }),
    ),
  ).then(valueFromExit);

  if (source === undefined) throw new Error('Expected an event source.');
  const outcome = await collectEval(source);
  const store = await openStore(join(root, '.attest', 'runs.db'));

  try {
    expect(await executeB2(store.runs.getRun(outcome.runId))).toMatchObject({
      status: 'completed',
    });
    expect(await readdir(join(root, '.attest', 'eval-runs'))).toEqual([]);
  } finally {
    await store.close();
  }
});

it('native root interruption cancels as input and joins evidence before propagating interruption', async () => {
  const root = await createEvalProject({
    agentSource: ECHO_AGENT.replace(
      'const request = JSON.parse(source);',
      'const request = JSON.parse(source); await new Promise(resolve => setTimeout(resolve, 10000));',
    ),
  });

  await Effect.runPromiseExit(
    Effect.scoped(
      Effect.gen(function* () {
        const ready = yield* Deferred.make<AsyncIterable<EvalEvent>>();

        const fiber = yield* Effect.forkScoped(
          withEvalApplication(
            Effect.gen(function* () {
              const source = yield* runConfiguration(
                parseWithSchemaSync(evalRunRequestSchema, {
                  schema: COMMAND_REQUEST_SCHEMA_ID,
                  command: 'eval.run',
                  all: true,
                }),
                {
                  argv: ['eval', 'run'],
                  signal: new AbortController().signal,
                  terminalFailure,
                  workingDirectory: root,
                },
              );

              yield* Deferred.succeed(ready, source);

              return yield* Effect.never;
            }),
          ),
        );

        const source = yield* Deferred.await(ready);
        yield* Effect.sleep(100);
        yield* Fiber.interrupt(fiber);
        const exit = yield* Fiber.await(fiber);
        expect(exit._tag).toBe('Failure');

        if (exit._tag === 'Failure') {
          expect(Cause.hasInterrupts(exit.cause)).toBe(true);
          expect(
            Context.getOrUndefined(Cause.annotations(exit.cause), EvalApplicationCompletion),
          ).toHaveLength(1);
        }

        const outcome = yield* Effect.promise(() => collectEval(source));
        expect(outcome.final).toMatchObject({
          exit_code: 130,
          result: { ok: false, error: { code: 'cancelled' } },
        });
        expect(outcome.events.some((event) => event.event === 'case_completed')).toBe(true);
        expect(yield* Effect.promise(() => readdir(join(root, '.attest', 'eval-runs')))).toEqual(
          [],
        );
      }),
    ),
  ).then(valueFromExit);
});
