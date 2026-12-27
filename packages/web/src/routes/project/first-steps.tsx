import { useQuery } from '@tanstack/react-query';
import { useDashboardSource } from '../../api/api-client-context.js';
import { testsQueryOptions } from '../../api/queries/runs.js';
import { EmptyState } from '../../components/empty/empty-state.js';
import { ReadError } from '../../components/errors/read-error.js';

/** The quickstart from the CLI README, after its `attest project init`. Change both together. */
const FIRST_COMMANDS = [
  `printf '%s\\n' '{"id":"refund","input":"refund policy","expected":"refund policy"}' > cases.jsonl`,
  `attest agent add echo --argv-json '["node","./agent.mjs"]' --timeout 5s`,
  'attest metric add exact --preset output-equals',
  'attest test add smoke --agent echo --metric exact',
  'attest test case import smoke ./cases.jsonl',
  'attest eval run smoke',
].join('\n');

/**
 * What to do in a project that has no run, on its own page and under All runs. Without a test there
 * is nothing to run yet, so the steps start at a file of cases. Hosts that cannot list tests say
 * only what fills the page.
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

  if (tests.error !== null && tests.data === undefined)
    return (
      <ReadError
        title="Could not read the project's tests"
        error={tests.error}
        onRetry={() => void tests.refetch()}
      />
    );

  if (tests.data?.length === 0)
    return (
      <EmptyState
        title="Nothing to run yet"
        description="A test sends its cases to your agent and checks each answer with a metric. Run these in the project's folder, with your own cases, agent command and names in place of the examples."
        command={FIRST_COMMANDS}
      />
    );

  return (
    <EmptyState
      title="No runs yet"
      description="A run sends each case to the agent and records its output, steps and checks."
      command={source.kind === 'local' ? 'attest eval run --all' : undefined}
    />
  );
};

export { FirstSteps };
