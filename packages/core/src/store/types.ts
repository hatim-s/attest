import type * as Effect from 'effect/Effect';
import type { RunFailureReason } from '@attest/contracts';
import type { StoreError } from './store-error.js';
import type {
  EvalPage,
  ProjectRunOverview,
  EvalRunPage,
  EvalCaseWindow,
  CaseHistoryPage,
  Activity,
  EvalSlice,
} from '../records/dashboard-schemas.js';
import type { PageQuery, RunPage, CaseSummaryPage } from '../records/page-schemas.js';
import type { ProjectRecord } from '../records/project-schemas.js';
import type {
  RunCancelOutcome,
  RunStartRequest,
  TestSummary,
} from '../records/run-control-schemas.js';
import type { CaseSummary, CaseVerdict } from '../records/projection-schemas.js';
import type { CacheStore } from './cache.js';
import type {
  CaseRecord,
  DiffCase,
  RunMetadata,
  RunRecord,
  RunSummary,
  RunCoverage,
  StoredAttempt,
  StoredCaseExecution,
  StoredMetricEvaluation,
} from './internal/record-schema.js';

/** Describes lifecycle states persisted for a run. */
type RunStatus = RunRecord['status'];

/** Supplies a preallocated immutable identity when another record owns the run id. */
interface RunIdentity {
  id: string;
  createdAt: string;
}

/**
 * The read contract for every run host. Writes stay on RunStore.
 * Missing runs fail with StoreError RUN_NOT_FOUND; a missing case in an existing run
 * fails with CASE_NOT_FOUND. Unknown cursors throw INVALID_CURSOR, including a case
 * cursor from another run. Invalid limits throw INVALID_LIMIT.
 * listRuns returns newest first with deterministic ties. Case order stays stable
 * across pages. Cursors are opaque and identify the last item of the prior page.
 * Limits default to DEFAULT_PAGE_LIMIT, 100, and accept integers from 1 through
 * MAX_PAGE_LIMIT, 1,000, inclusive.
 */
interface RunSource {
  getProjectOverview(): Effect.Effect<ProjectRunOverview, StoreError>;
  listEvals(query?: PageQuery): Effect.Effect<EvalPage, StoreError>;
  listEvalRuns(
    suiteName: string,
    query?: PageQuery & { since?: string; until?: string },
  ): Effect.Effect<EvalRunPage, StoreError>;
  getEvalCaseWindow(
    suiteName: string,
    query?: PageQuery,
  ): Effect.Effect<EvalCaseWindow, StoreError>;
  getCaseHistory(
    suiteName: string,
    caseId: string,
    query?: PageQuery,
  ): Effect.Effect<CaseHistoryPage, StoreError>;
  getActivity(query: { from: string; to: string }): Effect.Effect<Activity, StoreError>;
  listRunSuites(runId: string): Effect.Effect<EvalSlice[], StoreError>;

  listRuns(query?: PageQuery): Effect.Effect<RunPage, StoreError>;
  getRun(runId: string): Effect.Effect<RunRecord, StoreError>;
  listCaseSummaries(
    runId: string,
    query?: PageQuery & { suiteName?: string },
  ): Effect.Effect<CaseSummaryPage, StoreError>;
  getCase(runId: string, suiteName: string, caseId: string): Effect.Effect<CaseRecord, StoreError>;
  getRunWithCases(
    runId: string,
  ): Effect.Effect<{ run: RunRecord; cases: CaseRecord[] }, StoreError>;
  /**
   * Reads every case of a run as the comparison sees it, in any order. For every case
   * getRunWithCases can read, the entry equals `toDiffCase(record)`. Hosts should answer without
   * loading payloads, and may answer for cases whose payloads (request, response, trace, metric
   * detail) are unreadable, where getRunWithCases would fail.
   */
  listDiffCases(runId: string): Effect.Effect<DiffCase[], StoreError>;
}

/**
 * Lists projects and opens their run sources. Unknown keys throw StoreError PROJECT_NOT_FOUND.
 * Keys match /^[a-z0-9][a-z0-9-]{0,63}$/. listProjects returns keys in ascending order.
 */
interface ProjectCatalog {
  listProjects(): Effect.Effect<ProjectRecord[], StoreError>;
  openProject(key: string): Effect.Effect<RunSource, StoreError>;
}

/**
 * Starts and cancels runs in one catalog project. Hosts that cannot run evals provide none.
 * Unknown keys throw StoreError PROJECT_NOT_FOUND; a project these runs cannot reach throws
 * CONTROL_UNAVAILABLE; a run that does not start throws RUN_START_FAILED with the diagnostics;
 * a project that does not load, or a cancel the project refuses, throws PROJECT_UNLOADABLE with
 * the diagnostics; cancelling an unknown run throws RUN_NOT_FOUND. Concurrent runs in one project
 * are allowed.
 */
interface RunControl {
  listTests(projectKey: string): Effect.Effect<TestSummary[], StoreError>;
  /** Resolves once the run is recorded, so its id can be read straight away. */
  startRun(
    projectKey: string,
    request: RunStartRequest,
  ): Effect.Effect<{ runId: string }, StoreError>;
  cancelRun(
    projectKey: string,
    runId: string,
  ): Effect.Effect<{ outcome: RunCancelOutcome }, StoreError>;
}

/** Defines durable run writes; reads come from RunSource. */
interface RunStore extends RunSource {
  createRun(metadata: RunMetadata, identity?: RunIdentity): Effect.Effect<RunRecord, StoreError>;
  // BOUNDARY: Hosts validate untrusted execution and metric records against the store schemas before writing their transaction.
  recordCase(
    runId: string,
    execution: unknown,
    evaluations: unknown,
    effectiveInputHash?: string,
  ): Effect.Effect<void, StoreError>;
  finalizeRun(
    runId: string,
    status: Exclude<RunStatus, 'running'>,
    reason?: RunFailureReason,
  ): Effect.Effect<RunRecord, StoreError>;
}

/** Owns the shared database context for run and cache operations. */
interface AttestStore {
  runs: RunStore;
  cache: CacheStore;
}

export {
  type AttestStore,
  type CaseRecord,
  type CaseSummary,
  type CaseVerdict,
  type DiffCase,
  type RunMetadata,
  type ProjectCatalog,
  type ProjectRecord,
  type RunControl,
  type RunIdentity,
  type RunRecord,
  type RunSource,
  type RunStore,
  type RunStatus,
  type RunSummary,
  type RunCoverage,
  type StoredCaseExecution,
  type StoredMetricEvaluation,
  type StoredAttempt,
};
