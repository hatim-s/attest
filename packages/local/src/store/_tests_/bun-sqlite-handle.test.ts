import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

import { openBunSqliteHandle } from '../internal/bun-sqlite-handle.js';

it.skipIf(process.versions.bun === undefined)(
  'releases cached Bun statements and checkpoints before a standalone copy',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'attest-bun-statements-'));
    const path = join(directory, 'runs.db');
    const handle = await openBunSqliteHandle(path);

    try {
      await handle.exec('PRAGMA journal_mode=WAL; CREATE TABLE items (id INTEGER PRIMARY KEY)');

      for (let id = 0; id < 10000; id++) {
        await handle.prepare('INSERT INTO items VALUES (?)').run(id);
        expect(await handle.prepare('SELECT id FROM items WHERE id = ?').all(id)).toEqual([{ id }]);
      }
    } finally {
      await handle.close();
    }

    try {
      expect(await readdir(directory)).toEqual(['runs.db']);
      const snapshot = join(directory, 'snapshot.db');
      await copyFile(path, snapshot);
      const reader = await openBunSqliteHandle(snapshot, { readOnly: true });

      try {
        expect(await reader.prepare('SELECT count(*) AS count FROM items').all()).toEqual([
          { count: 10000 },
        ]);
      } finally {
        await reader.close();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.versions.bun === undefined)(
  'rejects a call without values instead of reusing the previous ones',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'attest-bun-bindings-'));
    const handle = await openBunSqliteHandle(join(directory, 'runs.db'));

    try {
      const select = handle.prepare('SELECT ? AS value');
      await select.all(1);

      await expect(select.all()).rejects.toMatchObject({ code: 'DRIVER_MISUSE' });
    } finally {
      await handle.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
