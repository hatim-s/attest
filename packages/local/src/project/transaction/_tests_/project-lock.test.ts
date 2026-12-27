import { valueFromExit } from '../../../internal/effect-exit.js';
import * as Effect from 'effect/Effect';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { currentProcessOwner } from '../../../internal/process-presence.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  PROJECT_LOCK_FILE,
  PROJECT_LOCK_SCHEMA,
  acquireProjectLock,
  waitUntilUnlocked,
  releaseProjectLock,
  type ProjectLockMetadata,
} from '../project-lock.js';

const temporaryDirectories: string[] = [];

/** Creates an isolated project root for lock lifecycle tests. */
const createRoot = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'attest-project-lock-'));
  temporaryDirectories.push(root);

  return root;
};

/** Writes synthetic lock metadata without relying on another process. */
const writeLock = async (root: string, metadata: ProjectLockMetadata): Promise<void> => {
  const path = join(root, PROJECT_LOCK_FILE);
  await mkdir(path, { recursive: true });
  await writeFile(join(path, `${metadata.owner_token}.json`), `${JSON.stringify(metadata)}\n`, {
    mode: 0o600,
  });
};

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })),
  );
});

describe('project lock', () => {
  it('reclaims a directory lock whose owner is proven dead', async () => {
    const root = await createRoot();

    const stale: ProjectLockMetadata = {
      schema: PROJECT_LOCK_SCHEMA,
      ...valueFromExit(await Effect.runPromiseExit(currentProcessOwner())),
      owner_token: randomUUID(),
      pid: 2_147_483_647,
      created_at: '2026-08-07T00:00:00.000Z',
    };

    await writeLock(root, stale);
    const lock = valueFromExit(await Effect.runPromiseExit(acquireProjectLock(root)));

    try {
      expect(lock.metadata.owner_token).not.toBe(stale.owner_token);
    } finally {
      valueFromExit(await Effect.runPromiseExit(releaseProjectLock(lock)));
    }
  });

  it('never removes malformed lock metadata automatically', async () => {
    const root = await createRoot();
    const lockPath = join(root, PROJECT_LOCK_FILE);
    await mkdir(lockPath, { recursive: true });
    const ownerPath = join(lockPath, `${randomUUID()}.json`);
    await writeFile(ownerPath, '{"pid":"unknown"}\n');

    let failure: unknown;

    try {
      await Effect.runPromiseExit(waitUntilUnlocked(root)).then((exit) => valueFromExit(exit));
    } catch (error: unknown) {
      failure = error;
    }

    expect(failure).toMatchObject({
      code: 'project_locked',
      details: { lock_state: 'invalid' },
    });
    expect(await readFile(ownerPath, 'utf8')).toBe('{"pid":"unknown"}\n');
  });
});
