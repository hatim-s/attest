import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import type { DashboardSource } from '../../api/dashboard-source.js';
import { caseHistoryQueryOptions } from '../../api/queries/cases.js';
import { caseRecordQueryOptions, runSuitesQueryOptions } from '../../api/queries/runs.js';
import type { ShellTarget } from '../../shell/navigation.js';

/**
 * Whether the open run or case turned out to exist. It watches the reads the page itself makes and
 * never starts one: every query here is disabled, and a key with an empty part stays empty.
 */
const useTargetLoaded = (source: DashboardSource, target: ShellTarget): boolean => {
  const projectKey = target.kind === 'projects' ? '' : target.projectKey;
  const suiteName = 'evalId' in target ? target.evalId : '';
  const runId = 'runId' in target ? target.runId : '';
  const caseId = 'caseId' in target ? target.caseId : '';

  const suites = useQuery({
    ...runSuitesQueryOptions(source, projectKey, runId, false),
    enabled: false,
  });

  const record = useQuery({
    ...caseRecordQueryOptions(source, projectKey, { runId, suiteName, caseId }),
    enabled: false,
  });

  const history = useInfiniteQuery({
    ...caseHistoryQueryOptions(source, projectKey, suiteName, caseId),
    enabled: false,
  });

  switch (target.kind) {
    case 'project-run':
      return suites.data !== undefined;
    case 'run':
      return suites.data?.suites.some((slice) => slice.suiteName === suiteName) === true;
    case 'project-run-case':
    case 'run-case':
      return record.data !== undefined;
    case 'case':
      return history.data?.pages.some((page) => page.items.length > 0) === true;
    default:
      return false;
  }
};

export { useTargetLoaded };
