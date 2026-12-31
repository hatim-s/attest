import { contentHash } from '@tasdiq/core';
import { METRIC_RESOURCE_SCHEMA_ID, PROJECT_SCHEMA_ID } from '@tasdiq/contracts';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { LocalError } from '../../../errors/index.js';

const SCRIPT = 'tasdiq/metrics/code/score.ts';

const directories: string[] = [];

/** Creates files, and the folders they need, below a root. */
const writeFiles = async (root: string, files: Record<string, string>): Promise<void> => {
  for (const [path, contents] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), contents);
  }
};

/** Creates a folder under its real path that `removeProjects` deletes. */
const createFolder = async (files: Record<string, string> = {}): Promise<string> => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tasdiq-metric-project-')));
  directories.push(root);
  await writeFiles(root, files);

  return root;
};

/** Creates a loadable project with one metric that runs `score.ts`, plus the given files. */
const createMetricProject = async (files: Record<string, string>): Promise<string> => {
  const metric = {
    schema: METRIC_RESOURCE_SCHEMA_ID,
    id: 'score',
    name: 'Score',
    definition: { kind: 'exec', argv: ['bun', SCRIPT] },
  };

  const manifest = {
    schema: PROJECT_SCHEMA_ID,
    project_id: '01ARZ3NDEKTSV4RRFFQ69G5FAB',
    name: 'Metrics',
    resources: {
      agents: [],
      tests: [],
      datasets: [],
      metrics: [
        {
          id: metric.id,
          schema: metric.schema,
          path: 'tasdiq/metrics/score.json',
          content_hash: contentHash(metric),
        },
      ],
    },
  };

  return createFolder({
    'tasdiq.project.json': JSON.stringify(manifest),
    'tasdiq/metrics/score.json': JSON.stringify(metric),
    ...files,
  });
};

/** Returns the error of an operation that must fail in the way it documents. */
const failureOf = async <A>(operation: Promise<A>): Promise<LocalError> => {
  try {
    await operation;
  } catch (error) {
    if (error instanceof LocalError) return error;
    throw error;
  }

  throw new Error('Expected the operation to fail.');
};

const removeProjects = async (): Promise<void> => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
};

export { createFolder, createMetricProject, failureOf, removeProjects, SCRIPT, writeFiles };
