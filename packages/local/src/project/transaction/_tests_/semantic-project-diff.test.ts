import { valueFromExit } from '../../../internal/effect-exit.js';
import * as Effect from 'effect/Effect';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { loadProject } from '../../project-loader/index.js';
import { prepareProjectCandidate } from '../candidate-project.js';
import { candidateFromLoadedProject } from '../../../commands/project/load-command-project.js';
import { writeFixtureProject } from '../../../_tests_/support/project-transaction.js';
import { createSemanticProjectDiff } from '../semantic-project-diff.js';

const temporaryDirectories: string[] = [];

/** Creates one isolated valid project for semantic transaction tests. */
const createProject = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'tasdiq-semantic-diff-'));
  temporaryDirectories.push(root);
  await writeFixtureProject(root);

  return root;
};

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })),
  );
});

describe('semantic project candidates', () => {
  it('rebuilds canonical manifest hashes and deterministic file bytes', async () => {
    const root = await createProject();

    const loaded = await Effect.runPromiseExit(loadProject({ project: root })).then((exit) =>
      valueFromExit(exit),
    );

    let candidate = candidateFromLoadedProject(loaded);
    candidate = {
      ...candidate,
      tests: candidate.tests.map((entry, index) =>
        index === 0 ? { ...candidate.tests[0]!, name: 'Updated refund' } : entry,
      ),
    };

    const first = prepareProjectCandidate(candidate);
    const second = prepareProjectCandidate(structuredClone(candidate));

    expect(first.projectHash).toBe(second.projectHash);
    expect(first.files.get('tasdiq/tests/refund.json')?.contents).toBe(
      second.files.get('tasdiq/tests/refund.json')?.contents,
    );
    expect(first.files.get('tasdiq/tests/refund.json')?.contents).toMatch(/^\{\n  "agent_id"/u);
    expect(first.files.get('tasdiq/tests/refund.json')?.contents.endsWith('\n')).toBe(true);
    expect(first.project.project.resources.tests[0]?.content_hash).toBe(
      first.files.get('tasdiq/tests/refund.json')?.canonicalHash,
    );
  });

  it('reports field changes and reference detachments without authored values', async () => {
    const root = await createProject();

    const loaded = await Effect.runPromiseExit(loadProject({ project: root })).then((exit) =>
      valueFromExit(exit),
    );

    let candidate = candidateFromLoadedProject(loaded);
    candidate = {
      ...candidate,
      tests: candidate.tests.map((entry, index) =>
        index === 0 ? { ...candidate.tests[0]!, name: 'Sensitive authored value' } : entry,
      ),
    };
    candidate = {
      ...candidate,
      tests: candidate.tests.map((entry, index) =>
        index === 0 ? { ...candidate.tests[0]!, datasets: [] } : entry,
      ),
    };
    candidate = { ...candidate, datasets: [] };
    const prepared = prepareProjectCandidate(candidate);

    const diff = createSemanticProjectDiff(loaded, prepared.project);
    const rendered = JSON.stringify(diff);

    expect(diff.operations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ op: 'remove', resource: { id: 'refunds', type: 'dataset' } }),
        expect.objectContaining({ op: 'update', resource: { id: 'refund', type: 'test' } }),
        expect.objectContaining({ op: 'detach', resource: { id: 'refunds', type: 'dataset' } }),
      ]),
    );
    expect(rendered).toContain('/name');
    expect(rendered).not.toContain('Sensitive authored value');
  });

  it('reports a rename without detaching or attaching what moved with it', async () => {
    const root = await createProject();
    const loaded = valueFromExit(await Effect.runPromiseExit(loadProject({ project: root })));
    const candidate = candidateFromLoadedProject(loaded);

    const tests = candidate.tests.map((entry) => ({
      ...entry,
      id: entry.id === 'refund' ? 'returns' : entry.id,
      datasets: entry.datasets.map(() => ({ dataset_id: 'returned' })),
    }));

    const datasets = candidate.datasets.map((dataset) => ({
      ...dataset,
      metadata: { ...dataset.metadata, id: 'returned' },
    }));

    const { project } = prepareProjectCandidate({ ...candidate, datasets, tests });

    const { operations } = createSemanticProjectDiff(loaded, project, {
      renames: [
        { type: 'test', from: 'refund', to: 'returns' },
        { type: 'dataset', from: 'refunds', to: 'returned' },
      ],
    });

    expect(operations).toMatchObject([
      { op: 'rename', previous_id: 'refunds', references_added: [], references_removed: [] },
      { op: 'rename', previous_id: 'refund', references_added: [], references_removed: [] },
    ]);
  });
});
