import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AGENT_PROTOCOL } from '@attest/contracts';
import {
  diffRuns,
  toDiffCase,
  type RunSource,
  type StoredCaseExecution,
  type StoredMetricEvaluation,
} from '@attest/core';
import * as Effect from 'effect/Effect';
import { describe, expect, it } from 'vitest';

import { openSqliteHandle } from '../internal/open-sqlite-handle.js';
import { migrations } from '../migrations/registry.js';
import { openFixture, run } from './store-fixture.js';

const startedAt = '2026-08-06T00:00:00.000Z';

const execution = (
  caseId: string,
  overrides: Partial<Extract<StoredCaseExecution, { outcome: 'completed' }>> = {},
): StoredCaseExecution => ({
  caseId,
  suiteName: 'suite',
  outcome: 'completed',
  startedAt,
  durationMs: 1,
  request: {
    protocol: AGENT_PROTOCOL,
    run_id: '01K00000000000000000000001',
    case_id: caseId,
    input: { caseId },
  },
  response: { output: 'ok' },
  warnings: [],
  diagnostics: {},
  attempts: [],
  expectedMetrics: ['quality'],
  ...overrides,
});

const failedExecution = (
  caseId: string,
  outcome: 'invocation_error' | 'timeout' | 'cancelled',
): StoredCaseExecution => ({
  caseId,
  suiteName: 'suite',
  outcome,
  startedAt,
  durationMs: 1,
  request: {
    protocol: AGENT_PROTOCOL,
    run_id: '01K00000000000000000000001',
    case_id: caseId,
    input: { caseId },
  },
  warnings: [],
  diagnostics: {},
  attempts: [],
  expectedMetrics: ['quality'],
  errorCode: outcome === 'invocation_error' ? 'network' : outcome,
  errorMessage: 'did not complete',
});

const quality = (pass: boolean): StoredMetricEvaluation => ({
  metricName: 'quality',
  kind: 'assertion',
  status: 'evaluated',
  score: pass ? 1 : 0.25,
  pass,
});

const erroredQuality: StoredMetricEvaluation = {
  metricName: 'quality',
  kind: 'judge',
  status: 'error',
  error: { kind: 'judge', message: 'judge failed' },
};

/** Writes the rows a pre-projection database held, so opening it backfills their verdicts. */
const seedHistoricalRun = async (path: string): Promise<void> => {
  const handle = await run(openSqliteHandle(path));

  try {
    await handle.exec(migrations[0].sql);
    await handle.exec(
      "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, name TEXT, applied_at TEXT); INSERT INTO schema_migrations VALUES(1,'initial','now');",
    );
    await handle
      .prepare(
        "INSERT INTO runs(id,created_at,status,schema_id,config_hash,config_json) VALUES('historical',?,'running','attest.project','hash','{}')",
      )
      .run(startedAt);

    const insertCase = handle.prepare(
      `INSERT INTO cases(id,run_id,case_id,suite_name,outcome,started_at,duration_ms,input_hash,request_json,response_json,error_code,error_message,diagnostics_json,attempts_json,expected_metrics_json)
       VALUES(?,'historical',?,'suite',?,?,1,'old-input',?,?,?,?,?,'[]','["quality"]')`,
    );

    const request = JSON.stringify(execution('any').request);
    const output = '{"output":"ok"}';
    const agentError = '{"error":{"message":"agent failed"}}';
    const completed = ['completed', startedAt, request] as const;

    await insertCase.run('row-pass', 'pass-to-fail', ...completed, output, null, null, '{}');
    await insertCase.run('row-agent', 'agent-error', ...completed, agentError, null, null, '{}');
    await insertCase.run(
      'row-hook',
      'lifecycle-error',
      ...completed,
      output,
      null,
      null,
      '{"lifecycleError":"hook failed"}',
    );
    await insertCase.run(
      'row-timeout',
      'historical-only',
      'timeout',
      startedAt,
      request,
      null,
      'timeout',
      'timed out',
      '{}',
    );

    for (const rowId of ['row-pass', 'row-agent', 'row-hook'])
      await handle
        .prepare(
          "INSERT INTO metric_results(id,case_row_id,metric_name,kind,status,score,pass) VALUES(?,?,'quality','assertion','evaluated',1,1)",
        )
        .run(`${rowId}-metric`, rowId);

    await handle.exec(
      "UPDATE runs SET status='completed', finished_at='2026-08-06T00:01:00.000Z', summary_json='{}'",
    );
  } finally {
    await handle.close();
  }
};

describe('listDiffCases', () => {
  it('compares runs exactly as their fully loaded records do', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'attest-diff-cases-'));
    const path = join(directory, 'runs.db');
    await seedHistoricalRun(path);
    const fixture = await openFixture(path);

    try {
      const store = fixture.store.runs;

      const candidate = await run(
        store.createRun({ schemaId: 'attest.project', configHash: 'hash', configJson: '{}' }),
      );

      const recorded: [StoredCaseExecution, StoredMetricEvaluation[]][] = [
        [execution('pass-to-fail'), [quality(false)]],
        [execution('agent-error', { response: { error: { message: 'again' } } }), []],
        [execution('lifecycle-error'), [quality(true)]],
        [failedExecution('invocation-error', 'invocation_error'), []],
        [failedExecution('skipped', 'cancelled'), []],
        [execution('no-metrics', { expectedMetrics: [] }), []],
        [execution('missing-metric'), []],
        [execution('errored-metric'), [erroredQuality]],
        [execution('several-metrics'), [{ ...erroredQuality, metricName: 'zeta' }, quality(true)]],
      ];

      for (const [caseExecution, metrics] of recorded)
        await run(store.recordCase(candidate.id, caseExecution, metrics));

      const fullLoad: Pick<RunSource, 'getRun' | 'listDiffCases'> = {
        getRun: (runId) => store.getRun(runId),
        listDiffCases: (runId) =>
          Effect.map(store.getRunWithCases(runId), ({ cases }) => cases.map(toDiffCase)),
      };

      for (const [baseId, candidateId] of [
        ['historical', candidate.id],
        [candidate.id, 'historical'],
      ] as const) {
        const narrow = await run(diffRuns(store, baseId, candidateId));
        expect(narrow).toEqual(await run(diffRuns(fullLoad, baseId, candidateId)));
        expect(narrow.transitions).toHaveLength(10);
      }

      await expect(run(store.listDiffCases('unknown'))).rejects.toMatchObject({
        code: 'RUN_NOT_FOUND',
      });
    } finally {
      await fixture.close();
      await rm(directory, { recursive: true });
    }
  });
});
