import { useQuery } from '@tanstack/react-query';
import { useDashboardSource } from '../../api/api-client-context.js';
import { testsQueryOptions } from '../../api/queries/runs.js';
import { EmptyState } from '../../components/empty/empty-state.js';

/** The commands from the quickstart, with its example names. */
const FIRST_COMMANDS = [
  'attest agent add support --argv-json \'["node","./agent.mjs"]\'',
  'attest test add smoke --agent support --metric exact',
  'attest eval run smoke',
].join('\n');

/**
 * What to do in a project that has no run. Without a test there is nothing to run yet, so the steps
 * start at the agent. Hosts that cannot list tests say only what fills the page.
 */
const FirstSteps = ({ projectKey }: { projectKey: string }) => {
  const source = useDashboardSource();
  const { control } = source.capabilities;
  const tests = useQuery({ ...testsQueryOptions(source, projectKey), enabled: control });

  if (control && tests.isPending)
    return (
      <p className="attest-loading" role="status">
        Looking for tests...
      </p>
    );

  if (tests.data?.length === 0)
    return (
      <EmptyState
        title="Nothing to run yet"
        description="Tell Attest how to start your agent, add a test with its cases, then run it. Use your own command and names in place of the examples."
        command={FIRST_COMMANDS}
      />
    );

  return (
    <EmptyState
      title="No runs yet"
      description="An eval shows up here once a run records its results."
      command={source.kind === 'local' ? 'attest eval run --all' : undefined}
    />
  );
};

export { FirstSteps };
