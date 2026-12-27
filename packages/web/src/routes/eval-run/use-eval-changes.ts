import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { countChanges, type RunDiff } from '@tasdiq/core/records';
import { useDashboardSource } from '../../api/api-client-context.js';
import { diffQueryOptions } from '../../api/queries/runs.js';

/** One eval's part of a whole-run comparison, with the counts of that part. */
const evalChanges = (diff: RunDiff, suiteName: string) => {
  const transitions = diff.transitions.filter((transition) => transition.suiteName === suiteName);

  return { transitions, ...countChanges(transitions) };
};

type EvalChanges = ReturnType<typeof evalChanges>;

/**
 * What changed in one eval between a base run and this one. The summary, the list of cases that
 * did not pass and the open comparison share the read. Without a base nothing is fetched.
 */
const useEvalChanges = (
  projectKey: string,
  { suiteName, runId }: { suiteName: string; runId: string },
  baseRunId: string | undefined,
): UseQueryResult<EvalChanges> => {
  const source = useDashboardSource();

  return useQuery({
    ...diffQueryOptions(source, projectKey, baseRunId ?? '', runId),
    enabled: baseRunId !== undefined,
    select: (diff) => evalChanges(diff, suiteName),
  });
};

export { useEvalChanges };
