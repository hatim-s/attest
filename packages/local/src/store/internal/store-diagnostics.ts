import { StoreError } from '@attest/core';
import { LocalError } from '../../errors/index.js';
import { errnoCode } from '../../internal/errno-code.js';

type StoreProblem = 'damaged' | 'newer' | 'older' | 'full' | 'readonly';

/** Classifies native Node, Bun and libsql error codes without printing driver messages. */
// BOUNDARY: SQLite drivers and filesystem calls supply different untrusted error representations.
const storeProblem = (cause: unknown): StoreProblem | undefined => {
  if (!(cause instanceof Error)) return undefined;
  const systemCode = errnoCode(cause);

  const sqliteCode =
    'errcode' in cause && Number.isInteger(cause.errcode)
      ? Number(cause.errcode) & 0xff
      : undefined;

  if (cause instanceof StoreError) {
    if (cause.code === 'SCHEMA_TOO_NEW') return 'newer';

    if (cause.code === 'CORRUPT_DATA') return 'damaged';
  }

  if (systemCode === 'ENOSPC' || systemCode === 'SQLITE_FULL' || sqliteCode === 13) return 'full';

  if (
    systemCode === 'EROFS' ||
    systemCode === 'EACCES' ||
    systemCode === 'EPERM' ||
    systemCode?.startsWith('SQLITE_READONLY') ||
    sqliteCode === 8
  )
    return 'readonly';

  if (
    systemCode === 'SQLITE_NOTADB' ||
    systemCode?.startsWith('SQLITE_CORRUPT') ||
    sqliteCode === 11 ||
    sqliteCode === 26
  )
    return 'damaged';

  const underlying = storeProblem(cause.cause);

  if (underlying !== undefined) return underlying;

  if (cause instanceof StoreError && cause.code === 'SCHEMA_OUTDATED') return 'older';
};

/** Names the affected store and the action a caller can take. */
const storeProblemMessage = (path: string, cause: Error): string => {
  switch (storeProblem(cause)) {
    case 'damaged':
      return `The run store at ${path} is damaged, so restore it from a backup or move it aside.`;
    case 'newer':
      return `The run store at ${path} was written by a newer version, so upgrade Attest before opening it.`;
    case 'older':
      return `The run store at ${path} needs a schema update, so open it with a compatible Attest writer.`;
    case 'full':
      return `The disk is full, so free space before retrying the run store at ${path}.`;
    case 'readonly':
      return `The run store at ${path} is not writable, so give Attest write access to its file and directory.`;
    case undefined:
      return `Could not access the run store at ${path}, so check its file and directory permissions.`;
  }
};

const runStoreError = (path: string, cause: Error): LocalError =>
  new LocalError('run_failed', storeProblemMessage(path, cause), { path, cause });

export { runStoreError, storeProblemMessage };
