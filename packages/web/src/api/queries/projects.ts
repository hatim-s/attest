import * as Effect from 'effect/Effect';
import { queryOptions } from '@tanstack/react-query';
import type { ProjectRunOverview } from '@tasdiq/core/records';
import type { DashboardSource } from '../dashboard-source.js';
import { queryKeys } from '../query-keys.js';
import { overviewPolicy, refreshPolicy } from './refresh.js';

/**
 * The catalog with one precomputed overview per project; the directory and sidebar share it. It
 * reads every project's store, so only the directory polls it. Inside a project, the change signal
 * refreshes it.
 */
const overviewsQueryOptions = (source: DashboardSource) =>
  queryOptions({
    queryKey: queryKeys.overviews(source.id),
    queryFn: ({ signal }) => Effect.runPromise(source.client.listOverviews({ signal })),
    ...refreshPolicy(source, false),
  });

/** One project's overview: small, and polled by every open page of the project. */
const projectOverviewQueryOptions = (source: DashboardSource, projectKey: string) =>
  queryOptions({
    queryKey: queryKeys.projectOverview({ sourceId: source.id, projectKey }),
    queryFn: ({ signal }): Promise<ProjectRunOverview> =>
      Effect.runPromise(source.client.getProjectOverview({ projectKey }, { signal })),
    ...overviewPolicy(source),
  });

export { overviewsQueryOptions, projectOverviewQueryOptions };
