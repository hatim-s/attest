import * as Schema from 'effect/Schema';
import {
  parseWithSchema,
  parseWithSchemaSync,
  portableProjectBundleSchema,
  type PortableProjectBundle,
} from '@tasdiq/contracts';

import { validatePortableMetricSource } from './portable-metric-source.js';

import { canonicalStringify, contentHash } from '../internal/canonical-json.js';
import { hashCanonicalJsonLines, hashProjectManifest } from './canonical-project.js';
import { EvalResolutionError, type ResolutionProject } from './resolution-project.js';

const metricScriptPath = /^tasdiq\/metrics\/code\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.(?:ts|py)$/u;

const metricImportPath =
  /^tasdiq\/metrics\/code\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.(?:ts|js|mjs|json|txt)$/u;

/** Reports whether a bundled metric can import this project file, so the bundle can carry it. */
const isMetricImportPath = (path: string): boolean => metricImportPath.test(path);

/** Validates source/resource parity and computes the same snapshot hashes as the local loader. */
// BOUNDARY: Uploaded portable project bundles are schema checked and their authored files and resource hashes are verified.
const resolvePortableProject = (input: PortableProjectBundle): ResolutionProject => {
  const parsed = parseWithSchema(portableProjectBundleSchema, input);

  if (!parsed.ok) {
    throw new EvalResolutionError('project_invalid', 'Invalid portable project bundle.', {
      details: {
        issues: parsed.error.issues.map(({ path, message }) => ({
          path: path.map(String),
          message,
        })),
      },
    });
  }

  const { resources, files, metric_builds: builds = {} } = parsed.value;
  const allowedFiles = new Set(['tasdiq.project.json']);

  // BOUNDARY: Authored bundle files are decoded and compared to their resolved resource data and expected content hash.
  const checkJson = (path: string, value: unknown, expectedHash?: string): string => {
    allowedFiles.add(path);
    const source = files[path];

    if (source === undefined)
      throw new EvalResolutionError('project_invalid', `Bundle is missing ${path}.`);
    let parsed: unknown;

    try {
      parsed = JSON.parse(source);
    } catch {
      throw new EvalResolutionError('project_invalid', `Invalid JSON in ${path}.`);
    }

    const hash = contentHash(parsed);

    if (
      canonicalStringify(parsed) !== canonicalStringify(value) ||
      (expectedHash !== undefined && hash !== expectedHash)
    ) {
      throw new EvalResolutionError(
        'project_invalid',
        `Bundle resource or hash differs from ${path}.`,
      );
    }

    return hash;
  };

  const manifest = checkJson('tasdiq.project.json', resources.project);

  const authoredHashes = (kind: 'agents' | 'tests' | 'metrics') =>
    Object.fromEntries(
      resources.project.resources[kind].map((entry) => {
        const resource = resources[kind].find(({ id }) => id === entry.id)!;

        return [entry.id, checkJson(entry.path, resource, entry.content_hash)];
      }),
    );

  const contentHashes = {
    manifest,
    agents: authoredHashes('agents'),
    tests: authoredHashes('tests'),
    metrics: authoredHashes('metrics'),
    datasets: Object.fromEntries(
      resources.project.resources.datasets.map((entry) => {
        const dataset = resources.datasets.find(({ metadata }) => metadata.id === entry.id)!;

        const metadata = checkJson(
          entry.metadata_path,
          dataset.metadata,
          entry.metadata_content_hash,
        );

        allowedFiles.add(entry.data_path);
        const source = files[entry.data_path];

        if (source === undefined)
          throw new EvalResolutionError('project_invalid', `Bundle is missing ${entry.data_path}.`);
        let rows: unknown[];

        try {
          rows = source
            .split(/\r?\n/u)
            .filter((line) => line.trim())
            .map((line) => parseWithSchemaSync(Schema.Json, JSON.parse(line)));
        } catch {
          throw new EvalResolutionError('project_invalid', `Invalid JSONL in ${entry.data_path}.`);
        }

        const data = hashCanonicalJsonLines(rows);

        if (
          canonicalStringify(rows) !== canonicalStringify(dataset.cases) ||
          data !== entry.data_content_hash
        ) {
          throw new EvalResolutionError(
            'project_invalid',
            `Bundle dataset or hash differs from ${entry.data_path}.`,
          );
        }

        return [entry.id, { data, metadata }];
      }),
    ),
  };

  const scripts = new Set(
    resources.metrics.map(({ definition }) =>
      definition.kind === 'exec' ? definition.argv[1] : undefined,
    ),
  );

  for (const path of Object.keys(builds)) {
    if (!path.endsWith('.ts') || !scripts.has(path) || files[path] === undefined) {
      throw new EvalResolutionError(
        'project_invalid',
        `Metric build ${path} does not belong to a TypeScript metric script in the bundle.`,
      );
    }
  }

  const hasBuilds = Object.keys(builds).length > 0;

  for (const path of Object.keys(files)) {
    // A build replaces its script. Other TypeScript beside a build is a helper that is already in it.
    const isBundled =
      path.endsWith('.ts') && (builds[path] !== undefined || (hasBuilds && !scripts.has(path)));

    if (/\.(?:ts|py)$/u.test(path) && !isBundled) validatePortableMetricSource(path, files[path]!);

    const isMetricCode = metricScriptPath.test(path) || (hasBuilds && isMetricImportPath(path));

    if (!allowedFiles.has(path) && !isMetricCode)
      throw new EvalResolutionError('project_invalid', `Unreferenced bundle file ${path}.`);
  }

  return {
    ...resources,
    contentHashes,
    projectHash: hashProjectManifest(
      resources.project,
      resources.datasets.map(({ metadata }) => metadata),
    ),
  };
};

export { isMetricImportPath, resolvePortableProject };
