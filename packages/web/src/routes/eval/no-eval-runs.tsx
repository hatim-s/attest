import { Link } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { useDashboardSource } from '../../api/api-client-context.js';
import { testsQueryOptions } from '../../api/queries/runs.js';
import { EmptyState } from '../../components/empty/empty-state.js';

/**
 * An eval without a run is either new or a wrong address. Only a host that can start runs knows the
 * project's tests, so only there can the page tell which; a report holds every eval it has.
 */
const NoEvalRuns = ({ projectKey, suiteName }: { projectKey: string; suiteName: string }) => {
  const source = useDashboardSource();
  const { control } = source.capabilities;
  const tests = useQuery({ ...testsQueryOptions(source, projectKey), enabled: control });

  if (control && tests.isPending)
    return (
      <p className="attest-loading" role="status">
        Looking for {suiteName}...
      </p>
    );

  // A test somebody deleted keeps its runs, so this page only sees evals that never ran.
  const missing =
    source.kind === 'report' ||
    (tests.data !== undefined && !tests.data.some((test) => test.id === suiteName));

  if (missing)
    return (
      <EmptyState
        title={`There is no eval named ${suiteName}`}
        description={
          source.kind === 'report'
            ? 'This report does not include it.'
            : 'No test in this project has that id, and no run recorded it. The link may be out of date.'
        }
      >
        <Link to="/projects/$projectKey" params={{ projectKey }}>
          See the evals of this project
        </Link>
      </EmptyState>
    );

  if (tests.error !== null)
    return (
      <EmptyState
        title={`No run of ${suiteName}`}
        description="The project's tests could not be read, so this page cannot tell whether the eval exists."
        action={{ label: 'Try again', onAction: () => void tests.refetch() }}
      >
        <p className="attest-dim">{tests.error.message}</p>
      </EmptyState>
    );

  return (
    <EmptyState
      title="No runs yet"
      description={`A run sends each case of ${suiteName} to the agent and records its output, steps and checks.`}
      command={source.kind === 'local' ? `attest eval run ${suiteName}` : undefined}
    />
  );
};

export { NoEvalRuns };
