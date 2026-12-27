import {
  parseWithSchema,
  readUntrustedJsonPointer,
  projectResourcesSchema,
  toJsonPointer,
  type ProjectResources,
} from '@tasdiq/contracts';
import { expandTestCases, missingTurnWriter } from '@tasdiq/core';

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

type ResourceCollection = keyof ResourceSources;

/** The manifest ids of the resources that could not be read. */
type UnloadedResources = Record<ResourceCollection, ReadonlySet<string>>;

/** The fields that point to another resource. */
const REFERENCE_FIELDS = new Map<PropertyKey | undefined, ResourceCollection>([
  ['agent_id', 'agents'],
  ['dataset_id', 'datasets'],
  ['metric_id', 'metrics'],
]);

const isCollection = (value: PropertyKey | undefined): value is ResourceCollection =>
  value === 'agents' || value === 'datasets' || value === 'metrics' || value === 'tests';

/** True when an issue only says that something points to a resource that could not be read. */
const followsFromUnloaded = (
  path: readonly PropertyKey[],
  project: ProjectResources,
  unloaded: UnloadedResources,
): boolean => {
  const [root, , manifestCollection] = path;
  const field = path.at(-1);

  const collection =
    root === 'project' && field === 'id' ? manifestCollection : REFERENCE_FIELDS.get(field);

  const id = readUntrustedJsonPointer(project, toJsonPointer(path));

  return isCollection(collection) && [...unloaded[collection]].some((each) => each === id);
};

/**
 * Validates the loaded resources and identifies the authored source of each issue. A resource that
 * could not be read has its own diagnostic, so references to it are not reported again.
 */
const validateProjectResources = (
  project: ProjectResources,
  sources: ResourceSources,
  unloaded?: UnloadedResources,
) => {
  const validated = parseWithSchema(projectResourcesSchema, project);

  const issues: ProjectDiagnostic[] = validated.ok
    ? []
    : validated.error.issues.flatMap((issue) => {
        if (unloaded !== undefined && followsFromUnloaded(issue.path, project, unloaded)) return [];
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
              ? `tasdiq/datasets/${source.dataset_id}.jsonl`
              : `tasdiq/tests/${test.id}.json`,
        };
    }
  }

  return undefined;
};

export { validateProjectResources, findMissingProjectTurnWriter };
