import { backfillDashboardTotals } from '../internal/backfill-dashboard-totals.js';

/** Defines the initial database layout applied by the migration runner. */
const initialSchemaSql = `-- This initial schema is the only supported database layout.
CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'cancelled')),
  schema_id TEXT NOT NULL,
  config_hash TEXT NOT NULL,
  config_json TEXT NOT NULL,
  git_sha TEXT,
  git_branch TEXT,
  labels_json TEXT,
  summary_json TEXT
);

CREATE TABLE cases (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  case_id TEXT NOT NULL,
  suite_name TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('completed', 'invocation_error', 'timeout', 'cancelled')),
  started_at TEXT NOT NULL,
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  input_hash TEXT NOT NULL,
  request_json TEXT NOT NULL,
  response_json TEXT,
  error_code TEXT CHECK (error_code IN ('spawn_failed', 'timeout', 'output_cap_exceeded', 'nonzero_exit', 'http_status', 'network', 'invalid_envelope', 'cancelled')),
  error_message TEXT,
  warnings_json TEXT NOT NULL DEFAULT '[]',
  diagnostics_json TEXT NOT NULL,
  attempts_json TEXT NOT NULL,
  expected_metrics_json TEXT NOT NULL,
  trace_json TEXT,
  CHECK ((outcome = 'completed') = (response_json IS NOT NULL)),
  CHECK ((outcome = 'completed') = (error_code IS NULL)),
  CHECK ((error_code IS NULL) = (error_message IS NULL)),
  UNIQUE (run_id, suite_name, case_id)
);

CREATE TABLE metric_results (
  id TEXT PRIMARY KEY,
  case_row_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
  metric_name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('assertion', 'exec', 'judge')),
  status TEXT NOT NULL CHECK (status IN ('evaluated', 'error')),
  score REAL,
  pass INTEGER,
  rationale TEXT,
  details_json TEXT,
  error_json TEXT,
  judge_io_json TEXT,
  duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
  CHECK ((status = 'evaluated') = (score IS NOT NULL AND pass IS NOT NULL)),
  UNIQUE (case_row_id, metric_name)
);

CREATE TABLE spans (
  id TEXT PRIMARY KEY,
  case_row_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
  span_id TEXT NOT NULL,
  parent_span_id TEXT,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  start_time TEXT NOT NULL,
  end_time TEXT NOT NULL,
  status TEXT,
  tool_name TEXT,
  model_name TEXT,
  UNIQUE (case_row_id, span_id)
);

CREATE TABLE response_cache (
  cache_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('agent', 'judge')),
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT NOT NULL,
  PRIMARY KEY (kind, cache_key)
);

CREATE TRIGGER runs_no_terminal_update
BEFORE UPDATE ON runs
WHEN OLD.status != 'running'
BEGIN
  SELECT RAISE(ABORT, 'tasdiq: finalized runs are immutable');
END;

CREATE TRIGGER runs_no_terminal_delete
BEFORE DELETE ON runs
WHEN OLD.status != 'running'
BEGIN
  SELECT RAISE(ABORT, 'tasdiq: finalized runs are immutable');
END;

CREATE TRIGGER cases_no_finalized_insert
BEFORE INSERT ON cases
WHEN (SELECT status FROM runs WHERE id = NEW.run_id) != 'running'
BEGIN
  SELECT RAISE(ABORT, 'tasdiq: finalized runs are immutable');
END;

CREATE TRIGGER cases_no_finalized_update
BEFORE UPDATE ON cases
WHEN (SELECT status FROM runs WHERE id = OLD.run_id) != 'running'
  OR (SELECT status FROM runs WHERE id = NEW.run_id) != 'running'
BEGIN
  SELECT RAISE(ABORT, 'tasdiq: finalized runs are immutable');
END;

CREATE TRIGGER cases_no_finalized_delete
BEFORE DELETE ON cases
WHEN (SELECT status FROM runs WHERE id = OLD.run_id) != 'running'
BEGIN
  SELECT RAISE(ABORT, 'tasdiq: finalized runs are immutable');
END;

CREATE TRIGGER metric_results_no_finalized_insert
BEFORE INSERT ON metric_results
WHEN (SELECT runs.status FROM runs JOIN cases ON cases.run_id = runs.id WHERE cases.id = NEW.case_row_id) != 'running'
BEGIN
  SELECT RAISE(ABORT, 'tasdiq: finalized runs are immutable');
END;

CREATE TRIGGER metric_results_no_finalized_update
BEFORE UPDATE ON metric_results
WHEN (SELECT runs.status FROM runs JOIN cases ON cases.run_id = runs.id WHERE cases.id = OLD.case_row_id) != 'running'
  OR (SELECT runs.status FROM runs JOIN cases ON cases.run_id = runs.id WHERE cases.id = NEW.case_row_id) != 'running'
BEGIN
  SELECT RAISE(ABORT, 'tasdiq: finalized runs are immutable');
END;

CREATE TRIGGER metric_results_no_finalized_delete
BEFORE DELETE ON metric_results
WHEN (SELECT runs.status FROM runs JOIN cases ON cases.run_id = runs.id WHERE cases.id = OLD.case_row_id) != 'running'
BEGIN
  SELECT RAISE(ABORT, 'tasdiq: finalized runs are immutable');
END;

CREATE TRIGGER spans_no_finalized_insert
BEFORE INSERT ON spans
WHEN (SELECT runs.status FROM runs JOIN cases ON cases.run_id = runs.id WHERE cases.id = NEW.case_row_id) != 'running'
BEGIN
  SELECT RAISE(ABORT, 'tasdiq: finalized runs are immutable');
END;

CREATE TRIGGER spans_no_finalized_update
BEFORE UPDATE ON spans
WHEN (SELECT runs.status FROM runs JOIN cases ON cases.run_id = runs.id WHERE cases.id = OLD.case_row_id) != 'running'
  OR (SELECT runs.status FROM runs JOIN cases ON cases.run_id = runs.id WHERE cases.id = NEW.case_row_id) != 'running'
BEGIN
  SELECT RAISE(ABORT, 'tasdiq: finalized runs are immutable');
END;

CREATE TRIGGER spans_no_finalized_delete
BEFORE DELETE ON spans
WHEN (SELECT runs.status FROM runs JOIN cases ON cases.run_id = runs.id WHERE cases.id = OLD.case_row_id) != 'running'
BEGIN
  SELECT RAISE(ABORT, 'tasdiq: finalized runs are immutable');
END;

CREATE INDEX idx_cases_run ON cases(run_id);
CREATE INDEX idx_metric_results_case ON metric_results(case_row_id);
CREATE INDEX idx_spans_case ON spans(case_row_id);
CREATE INDEX idx_runs_created ON runs(created_at DESC);
`;

/** Projection rules are versioned with the schema, never repaired during reads. */
const dashboardSchemaSql = `
DROP TRIGGER cases_no_finalized_update;
DROP TRIGGER runs_no_terminal_update;
ALTER TABLE runs ADD COLUMN created_order TEXT;
ALTER TABLE runs ADD COLUMN selection_known INTEGER NOT NULL DEFAULT 0 CHECK(selection_known IN (0,1));
CREATE TABLE run_selected_cases (
 run_id TEXT NOT NULL REFERENCES runs(id), suite_name TEXT NOT NULL, case_id TEXT NOT NULL,
 PRIMARY KEY(run_id, suite_name, case_id)
) WITHOUT ROWID;
ALTER TABLE cases ADD COLUMN run_created_at TEXT;
ALTER TABLE cases ADD COLUMN is_eval INTEGER;
ALTER TABLE cases ADD COLUMN verdict TEXT CHECK(verdict IN ('pass','fail','error'));
CREATE TABLE run_suite_totals (
 run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
 suite_name TEXT NOT NULL,
 run_created_at TEXT NOT NULL,
 is_eval INTEGER NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('running','complete','incomplete')),
 planned INTEGER CHECK(planned IS NULL OR planned >= 0),
 recorded INTEGER NOT NULL CHECK(recorded >= 0),
 passed INTEGER NOT NULL CHECK(passed >= 0),
 failed INTEGER NOT NULL CHECK(failed >= 0),
 errored INTEGER NOT NULL CHECK(errored >= 0),
 skipped INTEGER NOT NULL CHECK(skipped >= 0),
 metricErrors INTEGER NOT NULL CHECK(metricErrors >= 0),
 scored INTEGER NOT NULL CHECK(scored >= 0),
 scoreSum REAL NOT NULL,
 CHECK(recorded = passed + failed + errored + skipped),
 CHECK(planned IS NULL OR recorded <= planned),
 PRIMARY KEY(run_id, suite_name)
) WITHOUT ROWID;
CREATE TABLE eval_suites (suite_name TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE TABLE suite_cases (suite_name TEXT NOT NULL, case_id TEXT NOT NULL, PRIMARY KEY(suite_name, case_id)) WITHOUT ROWID;

`;

const dashboardTriggersSql = `
CREATE TRIGGER selections_no_update BEFORE UPDATE ON run_selected_cases
BEGIN SELECT RAISE(ABORT, 'tasdiq: selection is immutable'); END;
CREATE TRIGGER selections_no_delete BEFORE DELETE ON run_selected_cases
BEGIN SELECT RAISE(ABORT, 'tasdiq: selection is immutable'); END;
CREATE TRIGGER selections_no_insert BEFORE INSERT ON run_selected_cases
WHEN (SELECT status FROM runs WHERE id = NEW.run_id) != 'running'
 OR (SELECT selection_known FROM runs WHERE id = NEW.run_id) = 1
BEGIN SELECT RAISE(ABORT, 'tasdiq: selection is immutable'); END;
CREATE TRIGGER runs_no_selection_update BEFORE UPDATE OF selection_known ON runs
WHEN OLD.selection_known = 1 OR NEW.selection_known != 1
BEGIN SELECT RAISE(ABORT, 'tasdiq: selection is immutable'); END;
CREATE TRIGGER runs_no_terminal_update BEFORE UPDATE ON runs
WHEN OLD.status != 'running'
BEGIN
 SELECT RAISE(ABORT, 'tasdiq: finalized runs are immutable');
END;
CREATE INDEX idx_runs_running ON runs(schema_id, id) WHERE status = 'running';
CREATE INDEX idx_totals_eval ON run_suite_totals(suite_name, is_eval, run_created_at DESC, run_id DESC);
CREATE INDEX idx_totals_state ON run_suite_totals(suite_name, is_eval, state, run_created_at DESC, run_id DESC);
CREATE INDEX idx_totals_created ON run_suite_totals(is_eval, run_created_at DESC, run_id DESC, suite_name);
CREATE INDEX idx_cases_history ON cases(suite_name, case_id, is_eval, run_created_at DESC, run_id DESC, verdict, outcome, duration_ms);
CREATE INDEX idx_cases_window ON cases(run_id, suite_name, case_id, verdict, outcome);
CREATE INDEX idx_cases_scoped ON cases(run_id, suite_name, id);
DROP INDEX idx_runs_created;
CREATE INDEX idx_runs_created ON runs(created_order DESC, id DESC);
CREATE TRIGGER cases_no_finalized_update
BEFORE UPDATE ON cases
WHEN (SELECT status FROM runs WHERE id = OLD.run_id) != 'running'
 OR (SELECT status FROM runs WHERE id = NEW.run_id) != 'running'
BEGIN
 SELECT RAISE(ABORT, 'tasdiq: finalized runs are immutable');
END;
CREATE TRIGGER cases_no_projection_update BEFORE UPDATE ON cases
BEGIN
 SELECT RAISE(ABORT, 'tasdiq: case projections are immutable');
END;
CREATE TRIGGER cases_no_projection_delete BEFORE DELETE ON cases
BEGIN
 SELECT RAISE(ABORT, 'tasdiq: case projections are immutable');
END;
CREATE TRIGGER cases_require_projection BEFORE INSERT ON cases
WHEN NEW.verdict IS NULL OR NEW.run_created_at IS NULL OR NEW.is_eval IS NULL
BEGIN
 SELECT RAISE(ABORT, 'tasdiq: missing case projection');
END;
CREATE TRIGGER totals_no_finalized_insert BEFORE INSERT ON run_suite_totals
WHEN (SELECT status FROM runs WHERE id = NEW.run_id) != 'running'
BEGIN
 SELECT RAISE(ABORT, 'tasdiq: finalized runs are immutable');
END;
CREATE TRIGGER totals_no_finalized_update BEFORE UPDATE ON run_suite_totals
WHEN (SELECT status FROM runs WHERE id = OLD.run_id) != 'running'
 OR (SELECT status FROM runs WHERE id = NEW.run_id) != 'running'
BEGIN
 SELECT RAISE(ABORT, 'tasdiq: finalized runs are immutable');
END;
CREATE TRIGGER totals_no_delete BEFORE DELETE ON run_suite_totals
BEGIN
 SELECT RAISE(ABORT, 'tasdiq: totals are immutable');
END;
CREATE TRIGGER metrics_no_update BEFORE UPDATE ON metric_results
WHEN (SELECT status FROM runs JOIN cases ON cases.run_id = runs.id WHERE cases.id = OLD.case_row_id) = 'running'
BEGIN
 SELECT RAISE(ABORT, 'tasdiq: metric evidence is immutable');
END;
CREATE TRIGGER metrics_no_delete BEFORE DELETE ON metric_results
WHEN (SELECT status FROM runs JOIN cases ON cases.run_id = runs.id WHERE cases.id = OLD.case_row_id) = 'running'
BEGIN
 SELECT RAISE(ABORT, 'tasdiq: metric evidence is immutable');
END;
`;

/**
 * Removes the list of error codes from `cases.error_code`. The record schema owns that list and
 * checks it on every write and read, so a new code needs no migration. SQLite cannot alter a check,
 * so this rebuilds the table with the same columns in the same order.
 *
 * `legacy_alter_table` keeps the rename from looking at the triggers of other tables, which name
 * `cases` while it does not exist.
 */
const openErrorCodesSql = `
PRAGMA legacy_alter_table=ON;
CREATE TABLE cases_rebuilt (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  case_id TEXT NOT NULL,
  suite_name TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('completed', 'invocation_error', 'timeout', 'cancelled')),
  started_at TEXT NOT NULL,
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  input_hash TEXT NOT NULL,
  request_json TEXT NOT NULL,
  response_json TEXT,
  error_code TEXT,
  error_message TEXT,
  warnings_json TEXT NOT NULL DEFAULT '[]',
  diagnostics_json TEXT NOT NULL,
  attempts_json TEXT NOT NULL,
  expected_metrics_json TEXT NOT NULL,
  trace_json TEXT,
  run_created_at TEXT,
  is_eval INTEGER,
  verdict TEXT CHECK(verdict IN ('pass','fail','error')),
  CHECK ((outcome = 'completed') = (response_json IS NOT NULL)),
  CHECK ((outcome = 'completed') = (error_code IS NULL)),
  CHECK ((error_code IS NULL) = (error_message IS NULL)),
  UNIQUE (run_id, suite_name, case_id)
);
INSERT INTO cases_rebuilt (
  id, run_id, case_id, suite_name, outcome, started_at, duration_ms, input_hash, request_json,
  response_json, error_code, error_message, warnings_json, diagnostics_json, attempts_json,
  expected_metrics_json, trace_json, run_created_at, is_eval, verdict
) SELECT
  id, run_id, case_id, suite_name, outcome, started_at, duration_ms, input_hash, request_json,
  response_json, error_code, error_message, warnings_json, diagnostics_json, attempts_json,
  expected_metrics_json, trace_json, run_created_at, is_eval, verdict
FROM cases;
DROP TABLE cases;
ALTER TABLE cases_rebuilt RENAME TO cases;
CREATE INDEX idx_cases_run ON cases(run_id);
CREATE INDEX idx_cases_history ON cases(suite_name, case_id, is_eval, run_created_at DESC, run_id DESC, verdict, outcome, duration_ms);
CREATE INDEX idx_cases_window ON cases(run_id, suite_name, case_id, verdict, outcome);
CREATE INDEX idx_cases_scoped ON cases(run_id, suite_name, id);
CREATE TRIGGER cases_no_finalized_insert BEFORE INSERT ON cases
WHEN (SELECT status FROM runs WHERE id = NEW.run_id) != 'running'
BEGIN SELECT RAISE(ABORT, 'tasdiq: finalized runs are immutable'); END;
CREATE TRIGGER cases_no_finalized_update BEFORE UPDATE ON cases
WHEN (SELECT status FROM runs WHERE id = OLD.run_id) != 'running'
 OR (SELECT status FROM runs WHERE id = NEW.run_id) != 'running'
BEGIN SELECT RAISE(ABORT, 'tasdiq: finalized runs are immutable'); END;
CREATE TRIGGER cases_no_finalized_delete BEFORE DELETE ON cases
WHEN (SELECT status FROM runs WHERE id = OLD.run_id) != 'running'
BEGIN SELECT RAISE(ABORT, 'tasdiq: finalized runs are immutable'); END;
CREATE TRIGGER cases_no_projection_update BEFORE UPDATE ON cases
BEGIN SELECT RAISE(ABORT, 'tasdiq: case projections are immutable'); END;
CREATE TRIGGER cases_no_projection_delete BEFORE DELETE ON cases
BEGIN SELECT RAISE(ABORT, 'tasdiq: case projections are immutable'); END;
CREATE TRIGGER cases_require_projection BEFORE INSERT ON cases
WHEN NEW.verdict IS NULL OR NEW.run_created_at IS NULL OR NEW.is_eval IS NULL
BEGIN SELECT RAISE(ABORT, 'tasdiq: missing case projection'); END;
PRAGMA legacy_alter_table=OFF;
`;

/**
 * Open connections keep prepared statements, and a schema change made by another process does not
 * drop them. A migration that drops or renames a column needs open readers reopened, or a reused
 * `SELECT *` can fail on Node or return values under the wrong column names on Bun.
 */
const migrations = [
  { version: 1, name: 'initial', sql: initialSchemaSql },
  {
    version: 2,
    name: 'dashboard-totals',
    sql: dashboardSchemaSql,
    backfill: backfillDashboardTotals,
    afterSql: dashboardTriggersSql,
  },
  {
    version: 3,
    name: 'open-error-codes',
    sql: openErrorCodesSql,
    // Dropping `cases` with foreign keys on would delete every metric result and span.
    withoutForeignKeys: true,
    // Only writes met the check, so a reader can open a store that still has it.
    readersCanSkip: true,
  },
] as const;

export { migrations };
