import { StoreError } from '@tasdiq/core';
import type { SqliteHandle, SqliteValue } from './sqlite-handle.js';
import { createStatementCache } from './statement-cache.js';

/** Owns native Bun statements because its node:sqlite wrapper cannot finalize them on close. */
const openBunSqliteHandle = async (
  path: string,
  options: { readOnly?: boolean } = {},
): Promise<SqliteHandle> => {
  const { Database, constants } = await import('bun:sqlite');
  const database = new Database(path, { readonly: options.readOnly, create: !options.readOnly });
  // macOS SQLite persists empty WAL sidecars by default. Let SQLite remove them on final writable close.
  const status = database.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, 0);

  if (status !== 0) {
    database.close(true);
    throw new Error(`Could not disable persistent Bun SQLite WAL: ${status}.`);
  }

  // database.query() keeps only 20 statements and does not finalize the ones it evicts.
  const statements = createStatementCache({
    prepare: (sql) => database.prepare(sql),
    release: (statement) => statement.finalize(),
  });

  /** Looks a statement up as it executes, so nothing can finalize it before it runs. */
  const statementFor = (sql: string, parameters: SqliteValue[]) => {
    const statement = statements.acquire(sql);

    // Called with no arguments, Bun keeps the previous bindings, where Node binds NULL.
    if (parameters.length === 0 && statement.paramsCount > 0)
      throw new StoreError('DRIVER_MISUSE', 'A SQLite statement with placeholders needs values.');

    return statement;
  };

  return {
    prepare: (sql) => ({
      all: (...parameters) =>
        Promise.resolve().then(() => statementFor(sql, parameters).all(...parameters)),
      run: (...parameters) =>
        Promise.resolve().then(() => statementFor(sql, parameters).run(...parameters)),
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
        if (database.inTransaction) database.exec('ROLLBACK');
      }),
    close: () =>
      Promise.resolve().then(() => {
        const failures: unknown[] = [];

        // Statements must be finalized before the journal mode change and the strict close.
        try {
          statements.clear();
        } catch (cause) {
          failures.push(cause);
        }

        if (!options.readOnly) {
          try {
            // A standalone readonly copy also needs a rollback-journal header on macOS SQLite.
            database.exec('PRAGMA busy_timeout=0; PRAGMA journal_mode=DELETE');
          } catch (cause) {
            // Another connection can retain WAL mode. SQLite retains its sidecars until a writable close can remove them.
            if (!(cause instanceof Error && 'code' in cause && cause.code === 'SQLITE_BUSY'))
              failures.push(cause);
          }
        }

        try {
          // Strict close confirms SQLite has released the connection and checkpointed its WAL.
          database.close(true);
        } catch (cause) {
          failures.push(cause);
        }

        if (failures.length > 0) throw new AggregateError(failures, 'Could not close Bun SQLite.');
      }),
  };
};

export { openBunSqliteHandle };
