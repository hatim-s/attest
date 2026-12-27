import { openBunSqliteHandle } from './bun-sqlite-handle.js';
import { loadNodeSqlite } from './load-node-sqlite.js';
import type { SqliteHandle } from './sqlite-handle.js';
import { createStatementCache } from './statement-cache.js';

type NodeTransactionObservation = { readonly isTransaction?: boolean };

interface NodeSqliteHandleOptions {
  readOnly?: boolean;
}

/** Opens node:sqlite lazily so unsupported Node runtimes can use the libsql fallback. */
const openNodeSqliteHandle = async (
  path: string,
  options: NodeSqliteHandleOptions = {},
): Promise<SqliteHandle | undefined> => {
  if (process.versions.bun !== undefined) return openBunSqliteHandle(path, options);

  const sqliteModule = loadNodeSqlite();

  if (sqliteModule === undefined) return undefined;

  const database = new sqliteModule.DatabaseSync(path, { readOnly: options.readOnly });
  const transactionState: NodeTransactionObservation = database;
  // StatementSync has no finalize method. database.close() finalizes every live statement, and
  // garbage collection finalizes the ones the cache evicts.
  const statements = createStatementCache({ prepare: (sql) => database.prepare(sql) });

  return {
    // The lookup happens at execution time, so nothing can evict the statement before it runs.
    prepare: (sql) => ({
      all: (...parameters) =>
        Promise.resolve().then(() => statements.acquire(sql).all(...parameters)),
      run: (...parameters) =>
        Promise.resolve().then(() => statements.acquire(sql).run(...parameters)),
    }),
    exec: (sql) =>
      Promise.resolve().then(() => {
        // A script can change the schema, and a reused statement keeps its old result columns.
        statements.clear();
        database.exec(sql);
      }),
    begin: (mode) =>
      Promise.resolve().then(() => database.exec(mode === 'read' ? 'BEGIN' : 'BEGIN IMMEDIATE')),
    commit: () => Promise.resolve().then(() => database.exec('COMMIT')),
    rollback: () =>
      Promise.resolve().then(() => {
        if (transactionState.isTransaction === false) return;

        try {
          database.exec('ROLLBACK');
        } catch (error) {
          // Node 22.15 has no transaction-state getter. ROLLBACK reports SQLITE_ERROR
          // when SQLite has already ended the transaction after the primary failure.
          if (
            transactionState.isTransaction !== undefined ||
            !(error instanceof Error && 'errcode' in error && error.errcode === 1)
          )
            throw error;
        }
      }),
    close: () =>
      Promise.resolve().then(() => {
        statements.clear();
        database.close();
      }),
  };
};

export { openNodeSqliteHandle };
