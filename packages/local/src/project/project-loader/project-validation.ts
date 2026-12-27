import {
  parseWithSchema,
  projectResourcesSchema,
  toJsonPointer,
  type ProjectResources,
} from '@attest/contracts';
import { expandTestCases, missingTurnWriter } from '@attest/core';

import { PROJECT_MANIFEST_FILE } from '../discover-project.js';
import type { ProjectDiagnostic } from '../project-errors.js';

type ResourceSources = {
  agents: readonly string[];
  datasets: readonly { data: string; metadata: string }[];
  metrics: readonly string[];
  tests: readonly string[];
};

type ProjectIssueSource = { path: PropertyKey[]; source: string };

function isIssueIndex(value: PropertyKey | undefined): value is number {
  return typeof value === 'number';
}

/** Maps an aggregate schema issue path back to the authored file that holds the bad value. */
const sourceForProjectIssue = (
  path: readonly PropertyKey[],
  sources: ResourceSources,
): ProjectIssueSource => {
  const [collection, rawIndex, field, ...remaining] = path;

  if (collection === 'project') return { path: path.slice(1), source: PROJECT_MANIFEST_FILE };
  const index = isIssueIndex(rawIndex) ? rawIndex : -1;
  const fieldPath = field === undefined ? remaining : [field, ...remaining];

  if (collection === 'datasets') {
    const datasetSource = sources.datasets[index];

    if (field === 'metadata') {
      return { path: remaining, source: datasetSource?.metadata ?? PROJECT_MANIFEST_FILE };
    }

    return { path: fieldPath, source: datasetSource?.data ?? PROJECT_MANIFEST_FILE };
  }

  const collectionSources =
    collection === 'agents' || collection === 'metrics' || collection === 'tests'
      ? sources[collection]
      : undefined;

  return { path: fieldPath, source: collectionSources?.[index] ?? PROJECT_MANIFEST_FILE };
};

/** Validates the loaded resources and identifies the authored source of each issue. */
const validateProjectResources = (project: ProjectResources, sources: ResourceSources) => {
  const validated = parseWithSchema(projectResourcesSchema, project);

  const issues: ProjectDiagnostic[] = validated.ok
    ? []
    : validated.error.issues.map((issue) => {
        const { source, path } = sourceForProjectIssue(issue.path, sources);

        return {
          code: 'schema_invalid',
          message: issue.message,
          path: toJsonPointer(path),
          source,
        };
      });

  return { validated, issues };
};

/** Finds the first story that would need a writer to be runnable. */
const findMissingProjectTurnWriter = (project: ProjectResources) => {
  const datasets = new Map(project.datasets.map((dataset) => [dataset.metadata.id, dataset]));

  for (const test of project.tests) {
    for (const { case: testCase, source } of expandTestCases(test, datasets)) {
      const issue = missingTurnWriter(test, testCase);

      if (issue !== undefined)
        return {
          ...issue,
          source:
            source.kind === 'dataset'
              ? `attest/datasets/${source.dataset_id}.jsonl`
              : `attest/tests/${test.id}.json`,
        };
    }
  }

  return undefined;
};

export { validateProjectResources, findMissingProjectTurnWriter };
