/**
 * Kysely repeats the same SQL text for most writes, but list lengths change the text of multi-row
 * inserts and `IN (...)` lists, so the cache needs a bound.
 */
const DEFAULT_STATEMENT_CAPACITY = 256;

interface StatementCacheOptions<Statement> {
  /** Compiles one statement on a cache miss. */
  prepare: (sql: string) => Statement;
  /** Finalizes one statement. Omit it for drivers that only finalize on database close. */
  release?: (statement: Statement) => void;
  /** Statements kept before the least recently used one is released. Defaults to 256. */
  capacity?: number;
}

/**
 * Owns the prepared statements of one open handle, keyed by SQL text and evicted least recently
 * used first. A returned statement must run to completion before the next cache call, because that
 * call can release it.
 *
 * The owning handle empties the cache on its own `exec`. A schema change made through another
 * connection does not, so open readers must be reopened after a migration that drops or renames a
 * column.
 */
const createStatementCache = <Statement>({
  prepare,
  release,
  capacity = DEFAULT_STATEMENT_CAPACITY,
}: StatementCacheOptions<Statement>) => {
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

      // A Map iterates in insertion order, so the first entry is the least recently used one.
      const oldest = statements.entries().next().value;

      if (statements.size > capacity && oldest) {
        const [oldestSql, oldestStatement] = oldest;
        statements.delete(oldestSql);
        release?.(oldestStatement);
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
