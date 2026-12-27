import { mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { StoreError } from '@attest/core';
import * as Effect from 'effect/Effect';
import * as store from '@attest/local/store';
import { describe, expect, it, vi } from 'vitest';
import { createFixtureProject, runJson } from './support/cli-test-support.js';

describe('CLI error envelopes', () => {
  it('names the recording store without exposing the driver error', async () => {
    const root = await realpath(await createFixtureProject());
    const path = join(root, '.attest', 'runs.db');

    const open = vi
      .spyOn(store, 'openStore')
      .mockReturnValue(Effect.fail(new StoreError('WRITE_FAILED', 'secret store path')));

    try {
      const result = await runJson(root, ['agent', 'test', 'support', '--record']);
      expect(result.exitCode).toBe(4);

      if (result.document.ok) throw new Error('Expected recording to fail.');
      expect(result.document.error).toMatchObject({
        code: 'run_failed',
        message: `Could not open the run store at ${path}, so run attest project validate and retry the command.`,
        details: { file: path },
      });
      expect(JSON.stringify(result.document.error)).not.toContain('secret store path');
    } finally {
      open.mockRestore();
    }
  });

  it('names the recording store when a directory blocks opening runs.db', async () => {
    const root = await realpath(await createFixtureProject());
    const path = join(root, '.attest', 'runs.db');
    await mkdir(path, { recursive: true });
    const result = await runJson(root, ['agent', 'test', 'support', '--record']);
    expect(result.exitCode).toBe(4);

    if (result.document.ok) throw new Error('Expected recording to fail.');
    expect(result.document.error).toMatchObject({
      code: 'run_failed',
      message: `The run store at ${path} needs a regular file inside a non-symlinked .attest directory. Move the entry blocking that path, then retry.`,
      details: { file: path },
    });
  });
});
