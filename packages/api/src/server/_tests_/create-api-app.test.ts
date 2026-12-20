import { readExitValue } from '../error-response.js';
import * as Effect from 'effect/Effect';
import {
  createSingleProjectCatalog,
  diffRuns,
  StoreError,
  summarizeCaseRecord,
  toDiffCase,
  type ProjectCatalog,
  type RunControl,
  type RunSource,
} from '@attest/core';
import type { CaseRecord, RunRecord, RunStartRequest } from '@attest/core/records';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { createApiApp } from '../create-api-app.js';

const runs: RunRecord[] = ['candidate', 'base'].map((id) => ({
  id,
  schemaId: 'attest.project',
  configHash: id,
  configJson: '{}',
  createdAt: '2026-10-18T00:00:00.000Z',
  status: 'running',
}));

const cases: CaseRecord[] = [
  {
    rowId: 'row-1',
    runId: 'candidate',
    suiteName: 'a/b',
    caseId: 'one',
    inputHash: 'input',
    outcome: 'completed',
    startedAt: '2026-10-18T00:00:00.000Z',
    durationMs: 10,
    request: {
      protocol: 'attest.agent-invocation',
      run_id: 'candidate',
      case_id: 'one',
      input: {},
    },
    response: { output: 'ok' },
    attempts: [],
    warnings: [],
    diagnostics: {},
    expectedMetrics: [],
    metrics: [],
  },
];

const source: RunSource = {
  getProjectOverview: () =>
    Effect.succeed({
      evals: { items: [] },
      runningRunCount: 0,
      runningRunCountTruncated: false,
      lastRunAt: null,
    }),
  listEvals: () => Effect.succeed({ items: [] }),
  listEvalRuns: () => Effect.succeed({ items: [] }),
  getEvalCaseWindow: () => Effect.succeed({ runs: [], items: [] }),
  getCaseHistory: () => Effect.succeed({ items: [] }),
  getActivity: () =>
    Effect.succeed({
      coveredFrom: '2026-01-01T00:00:00.000Z',
      coveredTo: '2026-01-02T00:00:00.000Z',
      timezone: 'UTC',
      days: [],
      truncated: false,
    }),
  listRunSuites: () => Effect.succeed([]),

  listRuns: () => Effect.succeed({ items: runs }),
  getRun: (runId) =>
    Effect.gen(function* () {
      const run = runs.find((run) => run.id === runId);

      if (run === undefined)
        return yield* Effect.fail(new StoreError('RUN_NOT_FOUND', `Run ${runId} missing.`));

      return yield* Effect.succeed(run);
    }),
  listCaseSummaries: (runId) =>
    Effect.succeed({
      items: cases.flatMap((record) =>
        record.runId === runId ? [summarizeCaseRecord(record)] : [],
      ),
    }),
  getCase: (runId, suiteName, caseId) =>
    Effect.gen(function* () {
      const record = cases.find(
        (record) =>
          record.runId === runId && record.suiteName === suiteName && record.caseId === caseId,
      );

      if (record === undefined)
        return yield* Effect.fail(new StoreError('CASE_NOT_FOUND', 'Case missing.'));

      return yield* Effect.succeed(record);
    }),
  getRunWithCases: (runId) =>
    Effect.gen(function* () {
      return {
        run: yield* source.getRun(runId),
        cases: cases.filter((record) => record.runId === runId),
      };
    }),
  listDiffCases: (runId) =>
    Effect.succeed(cases.flatMap((record) => (record.runId === runId ? [toDiffCase(record)] : []))),
};

const project = { key: 'demo', name: 'Demo', root: '/work/demo' };

const catalogFor = (runSource: RunSource): ProjectCatalog =>
  createSingleProjectCatalog(project, runSource);

describe('createApiApp', () => {
  it('serves every source projection and comparisons when mounted', async () => {
    const app = new Hono().route('/api', createApiApp({ catalog: catalogFor(source) }));

    const expectations = [
      ['/projects', { items: [project] }],
      ['/projects/demo/runs', { items: runs }],
      ['/projects/demo/runs/candidate', runs[0]],
      ['/projects/demo/runs/candidate/cases', { items: cases.map(summarizeCaseRecord) }],
      ['/projects/demo/runs/candidate/cases/a%2Fb/one', cases[0]],
      [
        '/projects/demo/diffs/base/candidate',
        readExitValue(await Effect.runPromiseExit(diffRuns(source, 'base', 'candidate'))),
      ],
    ] as const;

    for (const [path, body] of expectations) {
      const response = await app.request(`/api${path}`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(body);
    }

    for (const path of ['/api/nope', '/api/runs']) {
      const missing = await app.request(path);
      expect(missing.status).toBe(404);
      expect(await missing.json()).toEqual({
        error: { code: 'ROUTE_NOT_FOUND', message: 'Route not found.' },
      });
    }
  });

  it('opens the project once per request and rejects unknown or malformed keys', async () => {
    const opened: string[] = [];
    const single = catalogFor(source);

    const app = createApiApp({
      catalog: {
        listProjects: () => single.listProjects(),
        openProject: (key) => {
          opened.push(key);

          return single.openProject(key);
        },
      },
    });

    expect((await app.request('/projects/demo/diffs/base/candidate')).status).toBe(200);
    expect(opened).toEqual(['demo']);

    const unknown = await app.request('/projects/other/runs');
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({
      error: { code: 'PROJECT_NOT_FOUND', message: 'Project other is not served here.' },
    });

    const malformed = await app.request('/projects/Not_A_Key/runs');
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({ error: { code: 'INVALID_REQUEST' } });
    expect(opened).toEqual(['demo', 'other']);
  });

  it('parses paging once and rejects invalid limits or equal comparison ids', async () => {
    const received: unknown[] = [];

    const app = createApiApp({
      catalog: catalogFor({
        ...source,
        listRuns: (query) =>
          Effect.gen(function* () {
            received.push(query);

            return yield* Effect.succeed({ items: [] });
          }),
      }),
    });

    await app.request('/projects/demo/runs?cursor=anchor&limit=2');
    await app.request('/projects/demo/runs');
    expect(received).toEqual([{ cursor: 'anchor', limit: 2 }, { limit: 100 }]);

    for (const path of [
      '/projects/demo/runs?limit=0',
      '/projects/demo/runs?limit=1001',
      '/projects/demo/runs?limit=1.5',
      '/projects/demo/diffs/base/base',
    ]) {
      const response = await app.request(path);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: 'INVALID_REQUEST' } });
    }

    expect(received).toHaveLength(2);
  });

  it.each([
    [new StoreError('RUN_NOT_FOUND', 'Run missing.'), 404, 'RUN_NOT_FOUND', 'Run missing.'],
    [new StoreError('CASE_NOT_FOUND', 'Case missing.'), 404, 'CASE_NOT_FOUND', 'Case missing.'],
    [new StoreError('INVALID_CURSOR', 'Cursor missing.'), 400, 'INVALID_CURSOR', 'Cursor missing.'],
    [new StoreError('INVALID_LIMIT', 'Bad limit.'), 400, 'INVALID_REQUEST', 'Bad limit.'],
    [
      new StoreError('CORRUPT_DATA', 'Unreadable row.'),
      500,
      'SOURCE_UNREADABLE',
      'Unreadable row.',
    ],
    [
      new StoreError('WRITE_FAILED', 'private details'),
      500,
      'INTERNAL_ERROR',
      'The API could not complete the request.',
    ],
    [
      new Error('private details'),
      500,
      'INTERNAL_ERROR',
      'The API could not complete the request.',
    ],
  ] as const)('maps %s to an actionable envelope', async (error, status, code, message) => {
    const app = createApiApp({
      catalog: catalogFor({
        ...source,
        listRuns: () =>
          Effect.gen(function* () {
            return yield* error instanceof StoreError ? Effect.fail(error) : Effect.die(error);
          }),
      }),
    });

    const response = await app.request('/projects/demo/runs');
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error: { code, message } });
  });

  it('keeps a StoreError defect internal rather than projecting it as a missing run', async () => {
    const app = createApiApp({
      catalog: catalogFor({
        ...source,
        listRuns: () => Effect.die(new StoreError('RUN_NOT_FOUND', 'private defect')),
      }),
    });

    const response = await app.request('/projects/demo/runs');
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: { code: 'INTERNAL_ERROR', message: 'The API could not complete the request.' },
    });
  });

  it('interrupts a request read without ending the shared catalog lifetime', async () => {
    let notifyStarted = () => {};

    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });

    let interrupted = false;
    let reads = 0;

    const app = createApiApp({
      catalog: catalogFor({
        ...source,
        listRuns: () => {
          reads += 1;

          if (reads > 1) return source.listRuns();

          return Effect.gen(function* () {
            notifyStarted();

            return yield* Effect.never;
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                interrupted = true;
              }),
            ),
          );
        },
      }),
    });

    const controller = new AbortController();
    const response = app.request('/projects/demo/runs', { signal: controller.signal });
    await started;
    controller.abort();
    expect((await response).status).toBe(500);
    expect(interrupted).toBe(true);
    expect((await app.request('/projects/demo/runs')).status).toBe(200);
  });

  describe('run control', () => {
    const post = (
      app: { request: (path: string, init: RequestInit) => Response | Promise<Response> },
      path: string,
      body?: string,
    ) =>
      app.request(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      });

    /** A control that records what the routes hand it. */
    const recordingControl = () => {
      const started: { projectKey: string; request: RunStartRequest }[] = [];
      const cancelled: string[] = [];

      const control: RunControl = {
        listTests: () =>
          Effect.succeed([{ id: 'smoke', name: 'Smoke', tags: ['fast'], caseCount: 2 }]),
        startRun: (projectKey, request) => {
          started.push({ projectKey, request });

          if (request.tags?.includes('broken') === true) {
            throw new StoreError('RUN_START_FAILED', 'The run did not start.', {
              details: { code: 'project_invalid', message: 'Test smoke has no cases.' },
            });
          }

          return Effect.succeed({ runId: 'run-new' });
        },
        cancelRun: (_projectKey, runId) => {
          cancelled.push(runId);

          if (runId === 'missing') throw new StoreError('RUN_NOT_FOUND', 'Run missing.');

          return Effect.succeed({ outcome: 'cancellation_requested' });
        },
      };

      return { control, started, cancelled };
    };

    it('answers every control route with CONTROL_UNAVAILABLE when the host injects none', async () => {
      const app = createApiApp({ catalog: catalogFor(source) });

      const responses = [
        await app.request('/projects/demo/tests'),
        await post(app, '/projects/demo/runs', JSON.stringify({ selection: { all: true } })),
        await post(app, '/projects/demo/runs/candidate/cancel'),
      ];

      for (const response of responses) {
        expect(response.status).toBe(501);
        expect(await response.json()).toEqual({
          error: { code: 'CONTROL_UNAVAILABLE', message: 'This host cannot start or cancel runs.' },
        });
      }
    });

    it('lists tests, starts and cancels runs through the injected control', async () => {
      const { control, started, cancelled } = recordingControl();
      const app = new Hono().route('/api', createApiApp({ catalog: catalogFor(source), control }));

      const tests = await app.request('/api/projects/demo/tests');
      expect(tests.status).toBe(200);
      expect(await tests.json()).toEqual({
        items: [{ id: 'smoke', name: 'Smoke', tags: ['fast'], caseCount: 2 }],
      });

      const request = { selection: { testIds: ['smoke'] }, tags: ['fast'], concurrency: 2 };
      const start = await post(app, '/api/projects/demo/runs', JSON.stringify(request));
      expect(start.status).toBe(201);
      expect(await start.json()).toEqual({ runId: 'run-new' });
      expect(started).toEqual([{ projectKey: 'demo', request }]);

      const cancel = await post(app, '/api/projects/demo/runs/candidate/cancel');
      expect(cancel.status).toBe(200);
      expect(await cancel.json()).toEqual({ outcome: 'cancellation_requested' });

      const missing = await post(app, '/api/projects/demo/runs/missing/cancel');
      expect(missing.status).toBe(404);
      expect(await missing.json()).toEqual({
        error: { code: 'RUN_NOT_FOUND', message: 'Run missing.' },
      });
      expect(cancelled).toEqual(['candidate', 'missing']);
    });

    it('rejects malformed start bodies before the control sees them', async () => {
      const { control, started } = recordingControl();
      const app = createApiApp({ catalog: catalogFor(source), control });

      for (const body of [
        undefined,
        '{',
        JSON.stringify({}),
        JSON.stringify({ selection: { all: false } }),
        JSON.stringify({ selection: { testIds: [] } }),
        JSON.stringify({ selection: { all: true, testIds: ['smoke'] } }),
        JSON.stringify({ selection: { all: true }, concurrency: 0 }),
        JSON.stringify({ selection: { all: true }, tags: [] }),
        JSON.stringify({ selection: { testIds: ['Smoke'] } }),
        JSON.stringify({ selection: { testIds: ['smoke', 'smoke'] } }),
        JSON.stringify({ selection: { all: true }, tags: ['fast', 'fast'] }),
      ]) {
        const response = await post(app, '/projects/demo/runs', body);
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: { code: 'INVALID_REQUEST' } });
      }

      expect(started).toEqual([]);
    });

    it('carries the CLI diagnostics of a run that did not start', async () => {
      const { control } = recordingControl();
      const app = createApiApp({ catalog: catalogFor(source), control });

      const response = await post(
        app,
        '/projects/demo/runs',
        JSON.stringify({ selection: { all: true }, tags: ['broken'] }),
      );

      expect(response.status).toBe(422);
      expect(await response.json()).toEqual({
        error: {
          code: 'RUN_START_FAILED',
          message: 'The run did not start.',
          details: { code: 'project_invalid', message: 'Test smoke has no cases.' },
        },
      });
    });

    it('checks the project key before reaching the control', async () => {
      const { control, started } = recordingControl();
      const app = createApiApp({ catalog: catalogFor(source), control });

      const response = await post(
        app,
        '/projects/other/runs',
        JSON.stringify({ selection: { all: true } }),
      );

      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ error: { code: 'PROJECT_NOT_FOUND' } });
      expect(started).toEqual([]);
    });
  });
});

it('joins one admitted start after request disconnect without replaying it', async () => {
  let enter = () => {};

  let finish = () => {};

  let starts = 0;

  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });

  const control: RunControl = {
    listTests: () => Effect.succeed([]),
    cancelRun: () => Effect.succeed({ outcome: 'already_terminal' }),
    startRun: () =>
      Effect.callback<{ runId: string }>((resume) => {
        starts++;
        enter();
        finish = () => resume(Effect.succeed({ runId: 'detached-run' }));
      }),
  };

  const app = createApiApp({ catalog: catalogFor(source), control });
  const controller = new AbortController();

  const pending = app.request('/projects/demo/runs', {
    method: 'POST',
    signal: controller.signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ selection: { all: true } }),
  });

  await entered;
  controller.abort();
  finish();
  const response = await pending;
  expect(response.status).toBe(201);
  expect(await response.json()).toEqual({ runId: 'detached-run' });
  expect(starts).toBe(1);
});
