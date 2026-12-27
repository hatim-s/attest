import { sql, type Kysely } from 'kysely';
import { EVAL_RUN_SCHEMA_ID, parseWithSchemaSync, stripStruct } from '@attest/contracts';
import * as Schema from 'effect/Schema';
import * as Effect from 'effect/Effect';
import { readStore, decodeStore, storeDecode } from './store-effect.js';
import { canonicalTime, activityBounds } from '@attest/core/records';
import {
  ACTIVITY_SLICE_LIMIT,
  bucketActivity,
  summarizeEvalSlices,
  toEvalSlice,
} from '@attest/core/analytics';
import {
  StoreError,
  parsePageLimit,
  sliceTotalsSchema,
  type PageQuery,
  type EvalSlice,
  type EvalCaseWindow,
  type CaseHistoryPage,
} from '@attest/core';
import type { CasesTable, Database, SuiteTotalsTable, RunsTable } from '../schema.js';
import { selectRunRow } from './row-mapping.js';

/** How many of an eval's newest rows in one stored state are searched for a complete one. */
const COMPLETE_LOOKBACK = 50;

/**
 * The newest complete slice among an eval's newest rows stored in one state. Older versions stored
 * some slices under a state the rule no longer gives them: an errored case made a slice
 * `incomplete`, and a cancelled run could be `complete`. Finished rows are immutable, so the counts
 * and the run's status decide. The lookback keeps the cost fixed however long the history is.
 */
const newestCompleteId = (state: 'complete' | 'incomplete') => sql`(
  SELECT recent.run_id FROM (
    SELECT run_id, run_created_at, planned, recorded, skipped FROM run_suite_totals
    WHERE suite_name = keys.suite_name AND is_eval = 1 AND state = ${state}
    ORDER BY run_created_at DESC, run_id DESC LIMIT ${COMPLETE_LOOKBACK}
  ) recent JOIN runs ON runs.id = recent.run_id
  WHERE recent.recorded > 0 AND recent.recorded = recent.planned AND recent.skipped = 0
    AND runs.status != 'cancelled'
  ORDER BY recent.run_created_at DESC, recent.run_id DESC LIMIT 1)`;

/** The newest slice in one state, in the stores' run order. */
const newestSlice = (slices: readonly EvalSlice[], state: EvalSlice['state']): EvalSlice | null =>
  slices
    .filter((slice) => slice.state === state)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.runId.localeCompare(a.runId))[0] ??
  null;

/** Bounded dashboard queries; no method counts history to produce pagination metadata. */
class DashboardReads {
  readonly #db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.#db = db;
  }

  /** Bounded overview counts are lower bounds when the corresponding truncation flag is set. */
  getProjectOverview = Effect.fn('DashboardReads.getProjectOverview')(
    function* (this: DashboardReads) {
      const evals = yield* this.listEvals({ limit: 500 });

      const running = yield* readStore(() =>
        this.#db
          .selectFrom('runs')
          .select('id')
          .where('status', '=', 'running')
          .where('schema_id', '=', EVAL_RUN_SCHEMA_ID)
          .limit(10001)
          .execute(),
      );

      const latest = yield* readStore(() =>
        this.#db
          .selectFrom('run_suite_totals')
          .select('run_created_at')
          .where('is_eval', '=', 1)
          .orderBy('run_created_at', 'desc')
          .orderBy('run_id', 'desc')
          .limit(1)
          .executeTakeFirst(),
      );

      return {
        evals,
        runningRunCount: Math.min(running.length, 10000),
        runningRunCountTruncated: running.length > 10000,
        lastRunAt: latest?.run_created_at ?? null,
      };
    }.bind(this),
  );

  /** Batches dashboard metadata with one JSON parameter; other local reads have separate limits. */
  private slices = Effect.fn('DashboardReads.slices')(
    function* (this: DashboardReads, rows: SuiteTotalsTable[]) {
      if (rows.length === 0) return [];
      const ids = JSON.stringify([...new Set(rows.map((row) => row.run_id))]);

      const runs = yield* readStore(() =>
        this.#db
          .selectFrom('runs')
          .select(['id', 'finished_at', 'status', 'git_branch', 'git_sha'])
          .where(sql<boolean>`id IN (SELECT value FROM json_each(${ids}))`)
          .execute(),
      );

      const byId = new Map(runs.map((run) => [run.id, run]));

      return yield* storeDecode('Invalid dashboard totals.', () =>
        rows.map((row) => this.slice(row, byId.get(row.run_id)!)),
      );
    }.bind(this),
  );

  /** Validates persisted totals at hydration, without fetching evidence. */
  private slice(
    row: SuiteTotalsTable,
    run: Pick<RunsTable, 'id' | 'finished_at' | 'status' | 'git_branch' | 'git_sha'>,
  ): EvalSlice {
    try {
      return toEvalSlice(
        parseWithSchemaSync(sliceTotalsSchema, row),
        {
          id: run.id,
          createdAt: row.run_created_at,
          finishedAt: run.finished_at ?? undefined,
          status: run.status,
          gitBranch: run.git_branch ?? undefined,
          gitSha: run.git_sha ?? undefined,
        },
        row.suite_name,
      );
    } catch (cause) {
      throw new StoreError(
        'CORRUPT_DATA',
        `Invalid stored dashboard totals in run ${row.run_id}, suite ${row.suite_name}.`,
        { cause },
      );
    }
  }

  /**
   * Catalog paging plus a fixed number of indexed reads per key in one statement. The newest row
   * overall and in each stored state give the latest and last finished slices. `toEvalSlice` then
   * decides each row's state again.
   */
  listEvals = Effect.fn('DashboardReads.listEvals')(
    function* (this: DashboardReads, query: PageQuery = {}) {
      const limit = yield* decodeStore(() => parsePageLimit(query));

      if (query.cursor !== undefined) {
        const cursorId = query.cursor;

        const anchor = yield* readStore(() =>
          this.#db
            .selectFrom('eval_suites')
            .select('suite_name')
            .where('suite_name', '=', cursorId)
            .executeTakeFirst(),
        );

        if (!anchor)
          return yield* Effect.fail(new StoreError('INVALID_CURSOR', 'Unknown eval cursor.'));
      }

      const rows = yield* readStore(() =>
        this.#db
          .selectFrom(
            sql<SuiteTotalsTable & { role: string }>`(
      WITH keys AS (SELECT suite_name FROM eval_suites WHERE suite_name > ${query.cursor ?? ''}
        ORDER BY suite_name LIMIT ${limit + 1}),
      roles(role) AS (VALUES ('latest'), ('complete'), ('incomplete'), ('whole'), ('covered'))
      SELECT t.*, roles.role FROM keys CROSS JOIN roles JOIN run_suite_totals t
      ON t.suite_name = keys.suite_name AND t.run_id = CASE roles.role
      WHEN 'latest' THEN (SELECT run_id FROM run_suite_totals WHERE suite_name = keys.suite_name AND is_eval=1 ORDER BY run_created_at DESC,run_id DESC LIMIT 1)
      WHEN 'whole' THEN ${newestCompleteId('complete')}
      WHEN 'covered' THEN ${newestCompleteId('incomplete')}
      ELSE (SELECT run_id FROM run_suite_totals WHERE suite_name = keys.suite_name AND is_eval=1 AND state=roles.role ORDER BY run_created_at DESC,run_id DESC LIMIT 1) END
      ORDER BY keys.suite_name,roles.role
    )`.as('page'),
          )
          .selectAll()
          .execute(),
      );

      const slices = yield* this.slices(rows);
      const grouped = new Map<string, Map<string, EvalSlice>>();
      rows.forEach((row, i) => {
        const roles = grouped.get(row.suite_name) ?? new Map<string, EvalSlice>();
        roles.set(row.role, slices[i]!);
        grouped.set(row.suite_name, roles);
      });

      const items = [...grouped.values()].slice(0, limit).map((roles) => {
        const found = [...roles.values()];

        return summarizeEvalSlices(
          roles.get('latest')!,
          newestSlice(found, 'complete'),
          newestSlice(found, 'incomplete'),
        );
      });

      return grouped.size > limit ? { items, nextCursor: items.at(-1)?.suiteName } : { items };
    }.bind(this),
  );

  /** Reads one keyset page, optionally restricted to a trend interval. No exact total is scanned. */
  listEvalRuns = Effect.fn('DashboardReads.listEvalRuns')(
    function* (
      this: DashboardReads,
      suiteName: string,
      query: PageQuery & { since?: string; until?: string } = {},
    ) {
      const limit = yield* decodeStore(() => parsePageLimit(query));

      let select = this.#db
        .selectFrom('run_suite_totals')
        .selectAll()
        .where('suite_name', '=', suiteName)
        .where('is_eval', '=', 1)
        .orderBy('run_created_at', 'desc')
        .orderBy('run_id', 'desc')
        .limit(limit + 1);

      const sinceInput = query.since;
      const untilInput = query.until;

      const since =
        sinceInput === undefined
          ? undefined
          : yield* decodeStore(() => canonicalTime(sinceInput, 'INVALID_LIMIT'));

      const until =
        untilInput === undefined
          ? undefined
          : yield* decodeStore(() => canonicalTime(untilInput, 'INVALID_LIMIT'));

      if (since !== undefined && until !== undefined && since >= until)
        return yield* Effect.fail(new StoreError('INVALID_LIMIT', 'Expected since before until.'));

      if (since !== undefined) select = select.where('run_created_at', '>=', since);

      if (query.cursor !== undefined) {
        const cursorId = query.cursor;

        const anchor = yield* readStore(() =>
          this.#db
            .selectFrom('run_suite_totals')
            .select('run_created_at')
            .where('suite_name', '=', suiteName)
            .where('run_id', '=', cursorId)
            .where('is_eval', '=', 1)
            .executeTakeFirst(),
        );

        if (!anchor)
          return yield* Effect.fail(new StoreError('INVALID_CURSOR', 'Unknown eval run cursor.'));

        if (until !== undefined && anchor.run_created_at >= until)
          return yield* Effect.fail(new StoreError('INVALID_CURSOR', 'Cursor outside interval.'));
        select = select.where(
          sql<boolean>`(run_created_at, run_id) < (${anchor.run_created_at}, ${query.cursor})`,
        );
      }

      if (query.cursor === undefined && until !== undefined)
        select = select.where('run_created_at', '<', until);

      const rows = yield* readStore(() => select.execute());

      const items = yield* this.slices(rows.slice(0, limit));

      return rows.length > limit ? { items, nextCursor: items.at(-1)?.runId } : { items };
    }.bind(this),
  );

  /** Pages identities before reading at most ten indexed outcome cells per case. */
  getEvalCaseWindow = Effect.fn('DashboardReads.getEvalCaseWindow')(
    function* (this: DashboardReads, suiteName: string, query: PageQuery = {}) {
      const limit = yield* decodeStore(() => parsePageLimit(query));

      let after = '';
      let runs: EvalSlice[];

      if (query.cursor !== undefined) {
        let token;

        try {
          if (query.cursor.length > 8192) throw new Error('Cursor too large');

          token = parseWithSchemaSync(
            stripStruct({
              suite: Schema.String,
              after: Schema.String,
              runs: Schema.Array(Schema.String).check(Schema.isMaxLength(10)),
            }),
            JSON.parse(Buffer.from(query.cursor, 'base64url').toString()),
          );

          if (token.suite !== suiteName) throw new Error('Foreign suite');
          after = token.after;
        } catch (cause) {
          return yield* Effect.fail(
            new StoreError('INVALID_CURSOR', 'Invalid case window cursor.', { cause }),
          );
        }

        const rows = yield* readStore(() =>
          this.#db
            .selectFrom('run_suite_totals')
            .selectAll()
            .where('suite_name', '=', suiteName)
            .where('is_eval', '=', 1)
            .where(
              sql<boolean>`run_id IN (SELECT value FROM json_each(${JSON.stringify(token.runs)}))`,
            )
            .execute(),
        );

        const byId = new Map((yield* this.slices(rows)).map((row) => [row.runId, row]));

        if (byId.size !== token.runs.length)
          return yield* Effect.fail(
            new StoreError('INVALID_CURSOR', 'Unknown run in case window cursor.'),
          );
        runs = token.runs.map((id) => byId.get(id)!);

        const anchor = yield* readStore(() =>
          this.#db
            .selectFrom('suite_cases')
            .select('case_id')
            .where('suite_name', '=', suiteName)
            .where('case_id', '=', after)
            .executeTakeFirst(),
        );

        if (!anchor)
          return yield* Effect.fail(
            new StoreError('INVALID_CURSOR', 'Unknown case in case window cursor.'),
          );
      } else runs = (yield* this.listEvalRuns(suiteName, { limit: 10 })).items;

      const rows = yield* readStore(() =>
        this.#db
          .selectFrom('suite_cases')
          .select('case_id')
          .where('suite_name', '=', suiteName)
          .where('case_id', '>', after)
          .orderBy('case_id')
          .limit(limit + 1)
          .execute(),
      );

      const page = rows.slice(0, limit);

      const outcomes =
        runs.length === 0 || page.length === 0
          ? []
          : yield* readStore(() =>
              this.#db
                // Pin lookups by run/case. The history index can otherwise scan every older outcome.
                .selectFrom(
                  sql<CasesTable>`(select * from cases indexed by idx_cases_window)`.as('cases'),
                )
                .select(['run_id', 'case_id', 'verdict', 'outcome'])
                .where('suite_name', '=', suiteName)
                .where(
                  'run_id',
                  'in',
                  runs.map((run) => run.runId),
                )
                .where(
                  'case_id',
                  'in',
                  sql<string>`(SELECT value FROM json_each(${JSON.stringify(page.map((row) => row.case_id))}))`,
                )
                .execute(),
            );

      const cells = new Map(
        outcomes.map((row) => [
          JSON.stringify([row.run_id, row.case_id]),
          row.outcome === 'cancelled' ? ('skipped' as const) : row.verdict,
        ]),
      );

      const items: EvalCaseWindow['items'] = page.map((row) => ({
        caseId: row.case_id,
        cells: runs.map((run) => cells.get(JSON.stringify([run.runId, row.case_id])) ?? null),
      }));

      return rows.length > limit
        ? {
            runs,
            items,
            nextCursor: Buffer.from(
              JSON.stringify({
                suite: suiteName,
                after: items.at(-1)?.caseId,
                runs: runs.map((run) => run.runId),
              }),
            ).toString('base64url'),
          }
        : { runs, items };
    }.bind(this),
  );

  /** Uses the covering case-history index, with stable run identity ties. */
  getCaseHistory = Effect.fn('DashboardReads.getCaseHistory')(
    function* (this: DashboardReads, suiteName: string, caseId: string, query: PageQuery = {}) {
      const limit = yield* decodeStore(() => parsePageLimit(query));

      let select = this.#db
        .selectFrom('cases')
        .innerJoin('runs', 'runs.id', 'cases.run_id')
        .select(['run_id', 'run_created_at', 'verdict', 'outcome', 'duration_ms', 'runs.status'])
        .where('cases.is_eval', '=', 1)
        .where('suite_name', '=', suiteName)
        .where('case_id', '=', caseId)
        .orderBy('run_created_at', 'desc')
        .orderBy('run_id', 'desc')
        .limit(limit + 1);

      if (query.cursor !== undefined) {
        const cursorId = query.cursor;

        const anchor = yield* readStore(() =>
          this.#db
            .selectFrom('cases')
            .select('run_created_at')
            .where('run_id', '=', cursorId)
            .where('suite_name', '=', suiteName)
            .where('case_id', '=', caseId)
            .where('is_eval', '=', 1)
            .executeTakeFirst(),
        );

        if (!anchor)
          return yield* Effect.fail(
            new StoreError('INVALID_CURSOR', 'Unknown case history cursor.'),
          );
        select = select.where(
          sql<boolean>`(run_created_at, run_id) < (${anchor.run_created_at}, ${query.cursor})`,
        );
      }

      const rows = yield* readStore(() => select.execute());

      const items: CaseHistoryPage['items'][number][] = [];

      for (const row of rows.slice(0, limit)) {
        items.push({
          runId: row.run_id,
          createdAt: row.run_created_at,
          runStatus: row.status,
          cell: row.outcome === 'cancelled' ? 'skipped' : row.verdict,
          durationMs: row.duration_ms,
        });
      }

      return rows.length > limit ? { items, nextCursor: items.at(-1)?.runId } : { items };
    }.bind(this),
  );

  /** UTC buckets over the newest ACTIVITY_SLICE_LIMIT slices; dense intervals report truncation. */
  getActivity = Effect.fn('DashboardReads.getActivity')(
    function* (this: DashboardReads, query: { from: string; to: string }) {
      const bounds = yield* decodeStore(() => activityBounds(query));

      const rows = yield* readStore(() =>
        this.#db
          .selectFrom('run_suite_totals')
          .select(['run_created_at', 'passed', 'failed', 'errored', 'skipped'])
          .where('is_eval', '=', 1)
          .where('run_created_at', '>=', bounds.from)
          .where('run_created_at', '<', bounds.to)
          .orderBy('run_created_at', 'desc')
          .orderBy('run_id', 'desc')
          .orderBy('suite_name')
          .limit(ACTIVITY_SLICE_LIMIT + 1)
          .execute(),
      );

      return bucketActivity(
        rows.map(({ run_created_at, ...counts }) => ({ createdAt: run_created_at, ...counts })),
        bounds,
      );
    }.bind(this),
  );

  /** Reads just the eval slices belonging to one run. */
  listRunSuites = Effect.fn('DashboardReads.listRunSuites')(
    function* (this: DashboardReads, runId: string) {
      const run = yield* readStore(() => selectRunRow(this.#db, runId).executeTakeFirst());

      if (!run) return yield* Effect.fail(new StoreError('RUN_NOT_FOUND', 'Run was not found.'));

      const rows = yield* readStore(() =>
        this.#db
          .selectFrom('run_suite_totals')
          .selectAll()
          .where('run_id', '=', runId)
          .orderBy('suite_name')
          .execute(),
      );

      return yield* storeDecode('Invalid dashboard totals.', () =>
        rows.map((row) => this.slice(row, run)),
      );
    }.bind(this),
  );
}

export { DashboardReads };
