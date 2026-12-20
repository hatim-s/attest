import { describe, expect, it } from 'vitest';

import { createStatementCache } from '../statement-cache.js';

describe('statement cache', () => {
  it('stays within its capacity by releasing the least recently used statement', () => {
    const prepared: string[] = [];
    const released: string[] = [];

    const cache = createStatementCache({
      prepare: (sql) => {
        prepared.push(sql);

        return { sql };
      },
      release: (statement) => released.push(statement.sql),
      capacity: 2,
    });

    cache.acquire('a');
    cache.acquire('b');
    cache.acquire('a');
    cache.acquire('c');
    expect(released).toEqual(['b']);

    cache.acquire('a');
    cache.acquire('b');
    expect(prepared).toEqual(['a', 'b', 'c', 'b']);
    expect(released).toEqual(['b', 'c']);
  });

  it('releases every statement on clear even when one release fails', () => {
    const released: string[] = [];

    const cache = createStatementCache({
      prepare: (sql) => sql,
      release: (statement) => {
        released.push(statement);

        if (statement === 'a') throw new Error('injected release failure');
      },
    });

    cache.acquire('a');
    cache.acquire('b');

    expect(() => cache.clear()).toThrow(AggregateError);
    expect(released).toEqual(['a', 'b']);
  });
});
