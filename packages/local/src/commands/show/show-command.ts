import { reportRunHistory, type RunHistoryNotice } from '../../run/reconcile-interrupted-runs.js';
import * as Effect from 'effect/Effect';
import type { CaseFilter, JsonValue } from '@tasdiq/contracts';

import type { LoadedProject } from '../../project/project-loader/index.js';
import type { CommandResult, ResourceShowResult } from '../shared/command-result.js';
import { loadCommandProject } from '../project/load-command-project.js';
import { findResource } from '../shared/resource-lookup.js';
import { findDataset } from '../test/test-resources.js';
import { redactAgentResource, redactMetricResource } from './redact-resource.js';
import { showCase, type CaseQuery } from './show-case.js';
import { discoverProject } from '../../project/discover-project.js';
import { showRun } from './show-run.js';

type AuthoredResourceType = 'agent' | 'dataset' | 'metric' | 'test';

/** Names what to show. Runs and cases come from the run store, the rest from the project. */
type ShowTarget =
  | { resourceType: AuthoredResourceType; id: string }
  | { resourceType: 'run'; id: string; cases: CaseFilter }
  | ({ resourceType: 'case' } & CaseQuery);

type ShowResourceType = ShowTarget['resourceType'];

type ShowCommandOptions = ShowTarget & {
  onRepair?: RunHistoryNotice;
  project?: string;
  workingDirectory: string;
};

const showAuthored = Effect.fn('showAuthored')(function* (
  project: LoadedProject,
  type: AuthoredResourceType,
  id: string,
) {
  switch (type) {
    case 'agent':
      return redactAgentResource(yield* findResource(type, project.agents, id, '<id>'));
    case 'metric':
      return redactMetricResource(yield* findResource(type, project.metrics, id, '<id>'));
    case 'test':
      return yield* findResource(type, project.tests, id, '<id>');
    case 'dataset': {
      const { cases, metadata } = yield* findDataset(project, id, '<id>');

      return { metadata, cases } satisfies JsonValue;
    }
  }
});

const showResource = Effect.fn('showResource')(function* (
  project: LoadedProject,
  target: Exclude<ShowTarget, { resourceType: 'run' | 'case' }>,
) {
  return {
    resource_type: target.resourceType,
    resource: yield* showAuthored(project, target.resourceType, target.id),
  };
});

/** Shows one validated canonical resource through the shared output envelope. */
const runShowCommand = Effect.fn('runShowCommand')(function* (options: ShowCommandOptions) {
  if (options.resourceType === 'run') {
    const { root } = yield* discoverProject(options);
    yield* reportRunHistory(root, options.onRepair);

    return {
      operation: 'show' as const,
      result: { resource_type: 'run' as const, resource: yield* showRun(root, options) },
    } satisfies CommandResult<'show', ResourceShowResult>;
  }

  if (options.resourceType === 'case') {
    const { root } = yield* discoverProject(options);
    yield* reportRunHistory(root, options.onRepair);

    return {
      operation: 'show' as const,
      result: { resource_type: 'case' as const, resource: yield* showCase(root, options) },
    } satisfies CommandResult<'show', ResourceShowResult>;
  }

  const project = yield* loadCommandProject({
    project: options.project,
    workingDirectory: options.workingDirectory,
  });

  return {
    operation: 'show' as const,
    projectHashBefore: project.projectHash,
    projectHashAfter: project.projectHash,
    result: yield* showResource(project, options),
  } satisfies CommandResult<'show', ResourceShowResult>;
});

export { runShowCommand, type ShowCommandOptions, type ShowResourceType, type ShowTarget };
