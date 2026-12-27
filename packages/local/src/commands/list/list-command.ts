import * as Effect from 'effect/Effect';
import { parseWithSchemaSync, storedRunSchema, type StoredRun } from '@attest/contracts';
import * as Schema from 'effect/Schema';

import { discoverProject } from '../../project/discover-project.js';
import type { LoadedProject } from '../../project/project-loader/index.js';
import type { CommandResult, ResourceListResult } from '../shared/command-result.js';
import { loadCommandProject } from '../project/load-command-project.js';
import { reportRunHistory, type RunHistoryNotice } from '../../run/reconcile-interrupted-runs.js';
import { withReadonlyRunStore } from '../run-store/readonly-run-store.js';
import { toStoredRun } from '../run-store/to-stored-run.js';

type ListResourceType = 'agents' | 'datasets' | 'metrics' | 'runs' | 'tests';

type ListCommandOptions = {
  onRepair?: RunHistoryNotice;
  project?: string;
  resourceType: ListResourceType;
  workingDirectory: string;
};

const listRuns = Effect.fn('listRuns')(function* (root: string) {
  return (
    (yield* withReadonlyRunStore(root, (store) =>
      Effect.gen(function* () {
        const items: StoredRun[] = [];
        let cursor: string | undefined;

        do {
          const page = yield* store.listRuns({ cursor });
          items.push(...page.items.map(toStoredRun));
          cursor = page.nextCursor;
        } while (cursor !== undefined);

        return parseWithSchemaSync(Schema.Array(storedRunSchema), items);
      }),
    )) ?? []
  );
});

const listResourceSummaries = Effect.fn('listResourceSummaries')(function* (
  project: LoadedProject,
  resourceType: Exclude<ListResourceType, 'runs'>,
) {
  if (resourceType === 'agents') {
    return {
      resource_type: 'agent' as const,
      items: project.agents.map(({ id, name, transport }) => ({
        id,
        name,
        transport: transport.kind,
      })),
    } satisfies ResourceListResult;
  }

  if (resourceType === 'tests') {
    return {
      resource_type: 'test' as const,
      items: project.tests.map(({ agent_id, cases, datasets, id, metrics, name }) => ({
        id,
        name,
        agent_id,
        case_count: cases.length,
        dataset_count: datasets.length,
        metric_count: metrics.length,
      })),
    } satisfies ResourceListResult;
  }

  if (resourceType === 'datasets') {
    return {
      resource_type: 'dataset' as const,
      items: project.datasets.map(({ metadata }) => ({
        id: metadata.id,
        name: metadata.name,
        case_count: metadata.case_count,
      })),
    } satisfies ResourceListResult;
  }

  return {
    resource_type: 'metric' as const,
    items: project.metrics.map(({ definition, id, name }) => ({
      id,
      name,
      kind: definition.kind,
    })),
  } satisfies ResourceListResult;
});

/** Lists deterministic resource summaries without creating missing local state. */
const runListCommand = Effect.fn('runListCommand')(function* (options: ListCommandOptions) {
  if (options.resourceType === 'runs') {
    const { root } = yield* discoverProject(options);
    yield* reportRunHistory(root, options.onRepair);

    return {
      operation: 'list' as const,
      result: { resource_type: 'run' as const, items: yield* listRuns(root) },
    } satisfies CommandResult<'list', ResourceListResult>;
  }

  const project = yield* loadCommandProject({
    project: options.project,
    workingDirectory: options.workingDirectory,
  });

  const result = yield* listResourceSummaries(project, options.resourceType);

  return {
    operation: 'list' as const,
    projectHashBefore: project.projectHash,
    projectHashAfter: project.projectHash,
    result,
  } satisfies CommandResult<'list', ResourceListResult>;
});

export { runListCommand, type ListCommandOptions, type ListResourceType };
