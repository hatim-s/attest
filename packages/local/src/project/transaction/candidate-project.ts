import {
  parseWithSchema,
  projectResourcesSchema,
  type AgentResource,
  type JsonValue,
  type DatasetResource,
  type MetricResource,
  type ProjectManifest,
  type ProjectResources,
  type TestCase,
  type TestResource,
} from '@tasdiq/contracts';

import {
  canonicalStringify,
  contentHash,
  hashCanonicalJsonLines,
  hashProjectManifest,
  serializeCanonicalJsonLines,
} from '@tasdiq/core';

import { schemaIssueDiagnostics } from '../../internal/schema-issue-diagnostics.js';
import { ProjectTransactionError } from './project-transaction-error.js';

type CandidateFile = {
  canonicalHash: string;
  contents: string;
  path: string;
};

type PreparedProjectCandidate = {
  files: ReadonlyMap<string, CandidateFile>;
  project: ProjectResources;
  projectHash: string;
};

const sortById = <T extends { id: string }>(values: readonly T[]): T[] =>
  [...values].sort(({ id: left }, { id: right }) => left.localeCompare(right, 'en'));

/** Renders generated JSON with canonical key ordering and one terminal newline. */
const renderCanonicalJsonFile = (value: JsonValue): string =>
  `${JSON.stringify(JSON.parse(canonicalStringify(value)), undefined, 2)}\n`;

/** Renders ordered JSONL records canonically, including a terminal newline when non-empty. */
const renderCanonicalJsonLinesFile = (values: readonly JsonValue[]): string => {
  const serialized = serializeCanonicalJsonLines(values);

  return serialized.length === 0 ? '' : `${serialized}\n`;
};

const addJsonResource = (
  files: Map<string, CandidateFile>,
  path: string,
  resource: AgentResource | MetricResource | TestResource,
): string => {
  const canonicalHash = contentHash(resource);
  files.set(path, {
    canonicalHash,
    contents: renderCanonicalJsonFile(resource),
    path,
  });

  return canonicalHash;
};

const addDataset = (
  files: Map<string, CandidateFile>,
  metadata: DatasetResource,
  cases: readonly TestCase[],
) => {
  const metadataPath = `tasdiq/datasets/${metadata.id}.meta.json`;
  const dataPath = `tasdiq/datasets/${metadata.id}.jsonl`;
  const metadataIntegrityHash = contentHash(metadata);
  const dataHash = hashCanonicalJsonLines(cases);
  files.set(metadataPath, {
    canonicalHash: metadataIntegrityHash,
    contents: renderCanonicalJsonFile(metadata),
    path: metadataPath,
  });
  files.set(dataPath, {
    canonicalHash: dataHash,
    contents: renderCanonicalJsonLinesFile(cases),
    path: dataPath,
  });

  return { dataHash, metadataIntegrityHash };
};

/** Rejects invalid ordinary mutations with field diagnostics. */
const validateCandidate = (project: ProjectResources): ProjectResources => {
  const validated = parseWithSchema(projectResourcesSchema, project);

  if (!validated.ok) {
    throw new ProjectTransactionError(
      'project_invalid',
      'This change would make the project invalid. Nothing was written.',
      {
        details: {
          diagnostics: schemaIssueDiagnostics(validated.error.issues),
        },
      },
    );
  }

  return validated.value;
};

/** Rebuilds a complete canonical project snapshot and validates every aggregate invariant. */
const prepareProjectCandidate = (
  candidate: ProjectResources,
  validate = validateCandidate,
): PreparedProjectCandidate => {
  const agents = sortById(candidate.agents);
  const tests = sortById(candidate.tests);

  const datasets = [...candidate.datasets].sort(({ metadata: left }, { metadata: right }) =>
    left.id.localeCompare(right.id, 'en'),
  );

  const metrics = sortById(candidate.metrics);
  const files = new Map<string, CandidateFile>();

  const agentEntries = agents.map((agent) => ({
    id: agent.id,
    schema: agent.schema,
    path: `tasdiq/agents/${agent.id}.json`,
    content_hash: addJsonResource(files, `tasdiq/agents/${agent.id}.json`, agent),
  }));

  const testEntries = tests.map((test) => ({
    id: test.id,
    schema: test.schema,
    path: `tasdiq/tests/${test.id}.json`,
    content_hash: addJsonResource(files, `tasdiq/tests/${test.id}.json`, test),
  }));

  const datasetEntries = datasets.map(({ cases, metadata }) => {
    const hashes = addDataset(files, metadata, cases);

    return {
      id: metadata.id,
      schema: metadata.schema,
      data_path: `tasdiq/datasets/${metadata.id}.jsonl`,
      data_content_hash: hashes.dataHash,
      metadata_path: `tasdiq/datasets/${metadata.id}.meta.json`,
      metadata_content_hash: hashes.metadataIntegrityHash,
    };
  });

  const metricEntries = metrics.map((metric) => ({
    id: metric.id,
    schema: metric.schema,
    path: `tasdiq/metrics/${metric.id}.json`,
    content_hash: addJsonResource(files, `tasdiq/metrics/${metric.id}.json`, metric),
  }));

  let manifest: ProjectManifest = {
    schema: candidate.project.schema,
    project_id: candidate.project.project_id,
    name: candidate.project.name,
    resources: {
      agents: agentEntries,
      tests: testEntries,
      datasets: datasetEntries,
      metrics: metricEntries,
    },
  };

  if (!(candidate.project.defaults === undefined)) {
    manifest = { ...manifest, defaults: candidate.project.defaults };
  }

  const project: ProjectResources = { agents, datasets, metrics, project: manifest, tests };
  const validated = validate(project);

  const projectHash = hashProjectManifest(
    validated.project,
    validated.datasets.map(({ metadata }) => metadata),
  );

  files.set('tasdiq.project.json', {
    canonicalHash: contentHash(validated.project),
    contents: renderCanonicalJsonFile(validated.project),
    path: 'tasdiq.project.json',
  });

  return { files, project: validated, projectHash };
};

export { prepareProjectCandidate, type PreparedProjectCandidate };
