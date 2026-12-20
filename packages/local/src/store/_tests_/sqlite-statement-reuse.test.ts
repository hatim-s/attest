import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { openNodeSqliteHandle } from '../internal/node-sqlite-handle.js';
import type { SqliteHandle } from '../internal/sqlite-handle.js';

// openNodeSqliteHandle picks the driver for the current runtime, so these cover Node and Bun.
let directory: string;

let handle: SqliteHandle;

let closed: boolean;

/** Observes native prepares on whichever driver this runtime uses. */
const spyOnPrepare = async () => {
  if (process.versions.bun === undefined) {
    const { DatabaseSync } = await import('node:sqlite');

    return vi.spyOn(DatabaseSync.prototype, 'prepare');
  }

  const { Database } = await import('bun:sqlite');

  return vi.spyOn(Database.prototype, 'prepare');
};

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'attest-statement-reuse-'));
  const opened = await openNodeSqliteHandle(join(directory, 'runs.db'));

  if (opened === undefined) throw new Error('This runtime has no native SQLite driver.');

  handle = opened;
  closed = false;

  await handle.exec('CREATE TABLE items (id INTEGER PRIMARY KEY)');
});

afterEach(async () => {
  vi.restoreAllMocks();

  if (!closed) await handle.close();
  await rm(directory, { recursive: true, force: true });
});

it('prepares a repeated query once', async () => {
  const prepare = await spyOnPrepare();
  const insert = 'INSERT INTO items VALUES (?)';

  for (let id = 0; id < 3; id++) await handle.prepare(insert).run(id);

  expect(prepare.mock.calls.filter(([sql]) => sql === insert)).toHaveLength(1);
});

it('runs a cached statement again after it fails, inside and outside a transaction', async () => {
  const insert = handle.prepare('INSERT INTO items VALUES (?) RETURNING id');
  await insert.all(1);
  await expect(insert.all(1)).rejects.toThrow();
  await expect(insert.all(2)).resolves.toEqual([{ id: 2 }]);

  await handle.begin();
  await expect(insert.all(2)).rejects.toThrow();
  await expect(insert.all(3)).resolves.toEqual([{ id: 3 }]);
  await handle.rollback();

  await expect(insert.all(3)).resolves.toEqual([{ id: 3 }]);
});

it('returns the new columns after a script changes the schema', async () => {
  const select = handle.prepare('SELECT * FROM items');
  await handle.prepare('INSERT INTO items VALUES (?)').run(1);
  await expect(select.all()).resolves.toEqual([{ id: 1 }]);

  await handle.exec('ALTER TABLE items ADD COLUMN label TEXT');

  await expect(select.all()).resolves.toEqual([{ id: 1, label: null }]);
});

it('finalizes cached statements on close', async () => {
  const prepare = await spyOnPrepare();
  await handle.prepare('SELECT id FROM items').all();
  // SAFETY: the spy wraps the driver's prepare, which returns a statement with an all() method.
  const statement = prepare.mock.results[0]?.value as { all(): object[] } | undefined;

  await handle.close();
  closed = true;

  expect(() => statement?.all()).toThrow(/finalized/);
  await expect(handle.prepare('SELECT id FROM items').all()).rejects.toThrow();
});
