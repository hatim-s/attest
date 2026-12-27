import type { ProjectOverviewList } from '@tasdiq/api/contract';
import type { DashboardSource } from '../../api/dashboard-source.js';

/**
 * The project the dashboard is about when there is nothing to choose from: the one in a report, or
 * the only project `tasdiq web` serves. A store that cannot be read stays in the directory, which
 * says why. A cloud workspace always lists its projects, since more can appear.
 */
const soleProject = (
  source: DashboardSource,
  list: ProjectOverviewList | undefined,
): string | undefined => {
  if (source.client.mode.kind === 'snapshot') return source.client.mode.projectKey;

  const [only, ...others] = list?.items ?? [];

  return source.kind === 'local' && only?.status === 'ready' && others.length === 0
    ? only.project.key
    : undefined;
};

export { soleProject };
