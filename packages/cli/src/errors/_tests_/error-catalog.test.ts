import { describe, expect, it } from 'vitest';
import { EvalResolutionError, StoreError } from '@tasdiq/core';
import { LocalError } from '@tasdiq/local';
import { CommanderError } from 'commander';
import * as Cause from 'effect/Cause';

import { createCliErrorCatalog } from '../error-catalog.js';
import { TasdiqCliError, renderCliError, serializeCliError } from '../cli-error.js';

describe('CLI error contracts', () => {
  it('serializes expected errors identically for human and JSON boundaries', () => {
    const failure = serializeCliError(
      new TasdiqCliError('project_changed', 'The project changed.', {
        path: '--if-project-hash',
        hint: 'Retry with the current hash.',
        details: { current_hash: 'a'.repeat(64) },
      }),
    );

    expect(failure).toEqual({
      error: {
        code: 'project_changed',
        message: 'The project changed.',
        path: '--if-project-hash',
        hint: 'Retry with the current hash.',
        retryable: true,
        details: { current_hash: 'a'.repeat(64) },
      },
      exitCode: 3,
    });
    expect(renderCliError(failure.error)).toBe(
      'project_changed: The project changed.\n' +
        'Path: --if-project-hash\n' +
        'Hint: Retry with the current hash.',
    );
  });

  it('normalizes unknown failures without exposing a stack', () => {
    const failure = serializeCliError(new Error('sensitive implementation detail'));

    expect(failure).toEqual({
      error: {
        code: 'internal_error',
        message: 'The command failed with an unknown internal error.',
        hint: 'Retry with the latest Tasdiq version and report the stable error details.',
        retryable: false,
      },
      exitCode: 4,
    });
  });
});

it('keeps exit code 1 for something that was graded and did not pass', () => {
  const { errors } = createCliErrorCatalog();

  // Read as numbers, because the type of the catalog rules out a 1 already.
  expect(errors.map(({ exit_code }) => Number(exit_code))).not.toContain(1);
  expect(errors.find(({ code }) => code === 'resource_not_found')?.exit_code).toBe(2);
  expect(errors.find(({ code }) => code === 'project_invalid')?.exit_code).toBe(2);
});

it('retains the safe public store code after native error migration', () => {
  const failure = serializeCliError(new StoreError('READ_FAILED', 'sensitive database detail'));
  expect(failure).toEqual({
    error: {
      code: 'internal_error',
      message: 'The command failed with an unclassified Tasdiq error.',
      hint: 'Retry with the latest Tasdiq version and report the stable error details.',
      retryable: false,
      details: { cause_code: 'READ_FAILED' },
    },
    exitCode: 4,
  });
});

it.each([
  [
    'a local error by its catalog code',
    new LocalError('project_locked', 'The project is locked.', {
      file: '.tasdiq/project.lock',
      hint: 'Wait for the other process.',
      details: { lock_state: 'held' },
    }),
    {
      error: {
        code: 'project_locked',
        message: 'The project is locked.',
        hint: 'Wait for the other process.',
        retryable: true,
        details: { lock_state: 'held', file: '.tasdiq/project.lock' },
      },
      exitCode: 3,
    },
  ],
  [
    'a Commander usage error as cli_usage',
    new CommanderError(1, 'commander.unknownOption', "error: unknown option '--nope'"),
    {
      error: {
        code: 'cli_usage',
        message: "error: unknown option '--nope'",
        hint: 'Run `tasdiq help --output json` and use a registered command path.',
        retryable: false,
      },
      exitCode: 2,
    },
  ],
  [
    'a coded error outside the catalog by its cause code',
    new EvalResolutionError('resource_not_found', 'sensitive resolution detail'),
    {
      error: {
        code: 'internal_error',
        message: 'The command failed with an unclassified Tasdiq error.',
        hint: 'Retry with the latest Tasdiq version and report the stable error details.',
        retryable: false,
        details: { cause_code: 'resource_not_found' },
      },
      exitCode: 4,
    },
  ],
  [
    'a foreign failure as an unknown internal error',
    new Cause.UnknownError(new Error('sensitive transport detail')),
    {
      error: {
        code: 'internal_error',
        message: 'The command failed with an unknown internal error.',
        hint: 'Retry with the latest Tasdiq version and report the stable error details.',
        retryable: false,
      },
      exitCode: 4,
    },
  ],
] as const)('renders %s', (_name, failure, expected) => {
  expect(serializeCliError(failure)).toEqual(expected);
});
