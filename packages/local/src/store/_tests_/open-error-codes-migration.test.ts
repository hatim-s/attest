import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENT_PROTOCOL } from '@attest/contracts';
import { expect, it, onTestFinished } from 'vitest';

import { openSqliteHandle } from '../internal/open-sqlite-handle.js';
import type { SqliteHandle } from '../internal/sqlite-handle.js';
import { migrateToLatest } from '../migration-runner.js';
import { migrations } from '../migrations/registry.js';
import { openFixture, openReadonlyFixture, run } from './store-fixture.js';

const RUN_ID = '01K00000000000000000000001';

const CREATED_AT = '2026-01-01T00:00:00.000Z';

/** Writes a version 2 store with one finished run, which has a metric result and a span. */
const seedVersionTwo = async (handle: SqliteHandle): Promise<void> => {
  const [initial, totals] = migrations;
  await handle.exec(initial.sql);
  await handle.exec(totals.sql);
  await handle.exec(totals.afterSql);
  await handle.exec(`
    CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
    INSERT INTO schema_migrations VALUES (1,'initial','now'), (2,'dashboard-totals','now');
    INSERT INTO runs(id,created_at,created_order,status,schema_id,config_hash,config_json)
      VALUES ('${RUN_ID}','${CREATED_AT}','${CREATED_AT}','running','attest.project','hash','{}');
    INSERT INTO cases(id,run_id,case_id,suite_name,outcome,started_at,duration_ms,input_hash,request_json,error_code,error_message,diagnostics_json,attempts_json,expected_metrics_json,run_created_at,is_eval,verdict)
      VALUES ('row','${RUN_ID}','case','suite','invocation_error','${CREATED_AT}',7,'input','{"protocol":"${AGENT_PROTOCOL}","run_id":"${RUN_ID}","case_id":"case","input":"hi"}','network','offline','{}','[]','["quality"]','${CREATED_AT}',0,'error');
    INSERT INTO metric_results(id,case_row_id,metric_name,kind,status,score,pass)
      VALUES ('metric','row','quality','assertion','evaluated',1,1);
    INSERT INTO spans(id,case_row_id,span_id,kind,name,start_time,end_time)
      VALUES ('span','row','s','tool','call','${CREATED_AT}','${CREATED_AT}');
    UPDATE runs SET status='completed', finished_at='${CREATED_AT}' WHERE id='${RUN_ID}';
  `);
};

/** Reads everything the rebuild could lose: each row that names a case, and each schema object. */
const readContents = async (handle: SqliteHandle) => ({
  cases: await handle.prepare('SELECT * FROM cases').all(),
  metrics: await handle.prepare('SELECT * FROM metric_results').all(),
  spans: await handle.prepare('SELECT * FROM spans').all(),
  objects: await handle
    .prepare('SELECT type, name, tbl_name FROM sqlite_master ORDER BY type, name')
    .all(),
});

it('rebuilds the cases of a version 2 store without losing evidence, and readers need no upgrade', async () => {
  const root = await mkdtemp(join(tmpdir(), 'attest-error-codes-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'runs.db');
  const handle = await run(openSqliteHandle(path));

  try {
    await seedVersionTwo(handle);
    const before = await readContents(handle);

    const reader = await openReadonlyFixture(path);
    expect(await run(reader.store.getCase(RUN_ID, 'suite', 'case'))).toMatchObject({
      errorCode: 'network',
    });
    await reader.close();

    await run(migrateToLatest(handle));

    expect(before.metrics).toHaveLength(1);
    expect(before.spans).toHaveLength(1);
    expect(await readContents(handle)).toEqual(before);
    expect(await handle.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(await handle.prepare('PRAGMA foreign_keys').all()).toEqual([{ foreign_keys: 1 }]);
    await expect(handle.exec('DELETE FROM cases')).rejects.toThrow('immutable');
  } finally {
    await handle.close();
  }

  const { store, close } = await openFixture(path);

  try {
    const { id } = await run(
      store.runs.createRun({ schemaId: 'attest.project', configHash: 'hash', configJson: '{}' }),
    );

    await run(
      store.runs.recordCase(
        id,
        {
          attempts: [],
          caseId: 'skipped',
          diagnostics: {},
          durationMs: 0,
          errorCode: 'case_runner_failed',
          errorMessage: 'An earlier case on this worker failed, so this case did not run.',
          expectedMetrics: [],
          outcome: 'invocation_error',
          request: { protocol: AGENT_PROTOCOL, run_id: id, case_id: 'skipped', input: 'hi' },
          startedAt: CREATED_AT,
          suiteName: 'suite',
          warnings: [],
        },
        [],
      ),
    );

    expect(await run(store.runs.getCase(id, 'suite', 'skipped'))).toMatchObject({
      errorCode: 'case_runner_failed',
    });
  } finally {
    await close();
  }
});
