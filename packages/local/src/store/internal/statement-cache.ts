/**
 * Kysely repeats the same SQL text for most writes, but list lengths change the text of multi-row
 * inserts and `IN (...)` lists, so the cache needs a bound.
 */
const DEFAULT_STATEMENT_CAPACITY = 256;

interface StatementCacheOptions<Statement> {
  prepare: (sql: string) => Statement;
  /** Finalizes one statement. Omit it for drivers that only finalize on database close. */
  release?: (statement: Statement) => void;
  capacity?: number;
}

/**
 * Owns the prepared statements of one open handle, keyed by SQL text and evicted least recently
 * used first. A returned statement must run to completion before the next cache call, because that
 * call can release it.
 */
const createStatementCache = <Statement>({
  prepare,
  release,
  capacity = DEFAULT_STATEMENT_CAPACITY,
}: StatementCacheOptions<Statement>) => {
  // A Map iterates in insertion order, so the first key is the least recently used one.
  const statements = new Map<string, Statement>();

  return {
    /** Returns the statement for this SQL, preparing it on a miss. A failed prepare caches nothing. */
    acquire: (sql: string): Statement => {
      const cached = statements.get(sql);

      if (cached !== undefined) {
        statements.delete(sql);
        statements.set(sql, cached);

        return cached;
      }

      const statement = prepare(sql);
      statements.set(sql, statement);

      if (statements.size > capacity) {
        for (const [oldestSql, oldest] of statements) {
          statements.delete(oldestSql);
          release?.(oldest);
          break;
        }
      }

      return statement;
    },
    /** Empties the cache, attempting every release even if one of them fails. */
    clear: (): void => {
      const failures: unknown[] = [];

      for (const statement of statements.values()) {
        try {
          release?.(statement);
        } catch (cause) {
          failures.push(cause);
        }
      }

      statements.clear();

      if (failures.length > 0)
        throw new AggregateError(failures, 'Could not release SQLite statements.');
    },
  };
};

export { createStatementCache };
