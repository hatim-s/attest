import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

import { AGENT_PROTOCOL } from '@tasdiq/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import { openTestStore as openStore, run as executeB1 } from '../../store/_tests_/b1-fixture.js';

import { writeProjectManifest } from '../../project/_tests_/write-project-manifest.js';
import { runReportCommand } from '../run-report-command.js';

const directories: string[] = [];

/** Creates one persisted run whose payload exercises inline-script escaping. */
const createRunFixture = async (directory: string): Promise<string> => {
  await writeProjectManifest(directory);
  await mkdir(join(directory, '.tasdiq'), { recursive: true });
  const store = await openStore(join(directory, '.tasdiq', 'runs.db'));

  try {
    const run = await executeB1(
      store.runs.createRun({
        schemaId: 'tasdiq.project',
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
    const directory = await mkdtemp(join(tmpdir(), 'tasdiq-report-command-'));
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
    expect(html).toContain('window.__TASDIQ_BOOTSTRAP__=');
    expect(html).toContain('\"totalCases\":1');
    expect(html).toContain('"score":1');
    expect(html).toContain('\\u003c/script>');
    await expect(
      executeB1(runReportCommand({ outputPath, runId, workingDirectory: directory })),
    ).rejects.toMatchObject({ code: 'output_exists', path: '--output-file' });
    await expect(
      executeB1(runReportCommand({ force: true, outputPath, runId, workingDirectory: directory })),
    ).resolves.toMatchObject({ caseCount: 1 });
  });

  it('writes a typed path outside the project but never through a symlinked name', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'tasdiq-report-command-'));
    const outside = await mkdtemp(join(tmpdir(), 'tasdiq-report-outside-'));
    directories.push(directory, outside);
    const runId = await createRunFixture(directory);

    const report = (outputPath: string, force = false) =>
      executeB1(runReportCommand({ force, outputPath, runId, workingDirectory: directory }));

    const absolute = join(outside, 'ci', 'run.html');
    await expect(report(absolute)).resolves.toMatchObject({ outputPath: absolute });
    await expect(
      report(relative(directory, join(outside, 'relative.html'))),
    ).resolves.toBeDefined();
    expect((await readdir(outside)).sort()).toEqual(['ci', 'relative.html']);
    expect(await readdir(join(outside, 'ci'))).toEqual(['run.html']);

    const target = join(outside, 'target.txt');
    await writeFile(target, 'keep');
    await symlink(target, join(outside, 'link.html'));

    for (const force of [false, true]) {
      await expect(report(join(outside, 'link.html'), force)).rejects.toMatchObject({
        code: 'output_path_invalid',
      });
    }

    expect(await readFile(target, 'utf8')).toBe('keep');
  });

  it('refuses to replace a file of a project, also of another one', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'tasdiq-report-command-'));
    const other = await mkdtemp(join(tmpdir(), 'tasdiq-report-other-'));
    directories.push(directory, other);
    const runId = await createRunFixture(directory);
    const manifest = join(other, 'tasdiq.project.json');
    await writeFile(manifest, 'keep');

    await expect(
      executeB1(
        runReportCommand({
          force: true,
          outputPath: manifest,
          runId,
          workingDirectory: directory,
        }),
      ),
    ).rejects.toMatchObject({ code: 'output_path_invalid', path: '--output-file' });
    expect(await readFile(manifest, 'utf8')).toBe('keep');
  });
});
