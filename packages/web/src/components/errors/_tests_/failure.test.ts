import { ApiError } from '@tasdiq/api/client';
import { expect, it } from 'vitest';
import { fileDiagnostics, isFinalError } from '../failure.js';

const unloadable = (details: ConstructorParameters<typeof ApiError>[3]) =>
  new ApiError(422, 'PROJECT_UNLOADABLE', 'Project validation failed.', details);

it('treats an answer from the server as final and a fault or a lost connection as passing', () => {
  expect(isFinalError(new ApiError(404, 'RUN_NOT_FOUND', 'No run.'))).toBe(true);
  expect(isFinalError(new ApiError(500, 'INTERNAL_ERROR', 'Fault.'))).toBe(false);
  expect(isFinalError(new Error('Failed to fetch'))).toBe(false);
});

it('lists the files a project load failure names, and nothing for details it does not know', () => {
  const diagnostics = [
    { code: 'schema_invalid', message: 'agent is not defined', source: 'a.json', path: '/agent' },
    { code: 'schema_invalid', message: 'Expected number', source: 'b.json', path: '/timeouts' },
  ];

  const failure = { code: 'project_invalid', message: 'Project validation failed.' };

  expect(
    fileDiagnostics(unloadable({ details: { ...failure, details: { diagnostics } } })),
  ).toEqual(diagnostics);

  expect(fileDiagnostics(unloadable({ details: { ...failure, details: ['a.json'] } }))).toEqual([]);
  expect(fileDiagnostics(unloadable({ details: failure }))).toEqual([]);
  expect(fileDiagnostics(new Error('Failed to fetch'))).toEqual([]);
});
