import { access, mkdir, mkdtemp, readFile, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AGENT_PROTOCOL } from '@attest/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import { openTestStore as openStore, run as executeB1 } from '../../store/_tests_/b1-fixture.js';

import { runReportCommand } from '../run-report-command.js';

const directories: string[] = [];

/** Creates one persisted run whose payload exercises inline-script escaping. */
const createRunFixture = async (directory: string): Promise<string> => {
  await mkdir(join(directory, '.attest'), { recursive: true });
  const store = await openStore(join(directory, '.attest', 'runs.db'));

  try {
    const run = await executeB1(
      store.runs.createRun({
        schemaId: 'attest.project',
        configHash: 'sha256:test',
        configJson: '{}',
      }),
    );

    await executeB1(
      store.runs.recordCase(
        run.id,
        {
          attempts: [],
          caseId: 'inline-script',
          diagnostics: {},
          durationMs: 4,
          expectedMetrics: ['safe'],
          outcome: 'completed',
          request: {
            protocol: AGENT_PROTOCOL,
            run_id: run.id,
            case_id: 'inline-script',
            input: '</script><script>bad()</script>',
          },
          response: { protocol: AGENT_PROTOCOL, output: 'safe' },
          startedAt: '2026-08-07T00:00:00.000Z',
          suiteName: 'report',
          warnings: [],
        },
        [{ kind: 'assertion', metricName: 'safe', pass: true, score: 1, status: 'evaluated' }],
      ),
    );
    await executeB1(store.runs.finalizeRun(run.id, 'completed'));

    return run.id;
  } finally {
    await store.close();
  }
};

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map(async (directory) => rm(directory, { recursive: true })),
  );
});

describe('runReportCommand', () => {
  it('writes a self-contained report and refuses overwrite without force', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'attest-report-command-'));
    directories.push(directory);
    const runId = await createRunFixture(directory);
    const outputPath = 'reports/run.html';

    const result = await executeB1(
      runReportCommand({
        outputPath,
        runId,
        workingDirectory: directory,
      }),
    );

    const html = await readFile(result.outputPath, 'utf8');

    expect(result).toMatchObject({ caseCount: 1, totalCaseCount: 1, truncated: false });
    expect(html).toContain('window.__ATTEST_BOOTSTRAP__=');
    expect(html).toContain('\"totalCases\":1');
    expect(html).toContain('"score":1');
    expect(html).toContain('\\u003c/script>');
    await expect(
      executeB1(runReportCommand({ outputPath, runId, workingDirectory: directory })),
    ).rejects.toMatchObject({ code: 'output_exists' });
    await expect(
      executeB1(runReportCommand({ force: true, outputPath, runId, workingDirectory: directory })),
    ).resolves.toMatchObject({ caseCount: 1 });
  });

  it('writes to an explicitly requested path outside the project', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'attest-report-command-'));
    const outside = await mkdtemp(join(tmpdir(), 'attest-report-outside-'));
    directories.push(directory, outside);
    const runId = await createRunFixture(directory);
    const outputPath = join(outside, 'run.html');

    const report = await executeB1(
      runReportCommand({
        outputPath,
        allowExternalOutput: true,
        runId,
        workingDirectory: directory,
      }),
    );

    expect(report.outputPath).toBe(outputPath);
    expect(await readFile(outputPath, 'utf8')).toContain('window.__ATTEST_BOOTSTRAP__=');
  });

  it('rejects a symlinked report output directory before outside-boundary writes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'attest-report-command-'));
    const outside = await mkdtemp(join(tmpdir(), 'attest-report-outside-'));
    directories.push(directory, outside);
    const runId = await createRunFixture(directory);
    await symlink(outside, join(directory, 'reports'));

    await expect(
      executeB1(
        runReportCommand({ outputPath: 'reports/run.html', runId, workingDirectory: directory }),
      ),
    ).rejects.toMatchObject({ code: 'output_write_failed', path: 'reports/run.html' });
    await expect(
      executeB1(
        runReportCommand({
          outputPath: 'reports/../escaped.html',
          runId,
          workingDirectory: directory,
        }),
      ),
    ).rejects.toMatchObject({ code: 'output_write_failed' });
    expect(await readdir(outside)).toEqual([]);
    await expect(access(join(directory, 'escaped.html'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
