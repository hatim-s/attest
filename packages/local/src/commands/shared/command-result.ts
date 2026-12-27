import type {
  AgentResource,
  CaseDetail,
  ChangeResult,
  CliWarning,
  DatasetResource,
  MetricResource,
  ProjectManifest,
  RunDetail,
  StoredRun,
  TestCase,
  TestResource,
  JsonValue,
} from '@tasdiq/contracts';

import type { NativeAgentConnectionResult } from '../agent/adapter/test-native-agent.js';

type CommandResult<Operation extends string, Result> = {
  operation: Operation;
  projectHashAfter?: string | null;
  projectHashBefore?: string | null;
  result: Result;
  warnings?: CliWarning[];
};

type ProjectCounts = {
  agents: number;
  datasets: number;
  metrics: number;
  tests: number;
};

/** Creating a project is a change that also says where the project is. */
type ProjectInitResult = ChangeResult & Required<Pick<ChangeResult, 'project'>>;

type ProjectShowResult = {
  project: ProjectManifest;
  project_hash: string;
  root: string;
};

type ProjectValidateResult = {
  counts: ProjectCounts;
  project_hash: string;
  valid: true;
};

type AgentListItem = Pick<AgentResource, 'id' | 'name'> & {
  transport: AgentResource['transport']['kind'];
};

type DatasetListItem = Pick<DatasetResource, 'case_count' | 'id' | 'name'>;

type MetricListItem = Pick<MetricResource, 'id' | 'name'> & {
  kind: MetricResource['definition']['kind'];
};

type TestListItem = Pick<TestResource, 'agent_id' | 'id' | 'name'> & {
  case_count: number;
  dataset_count: number;
  metric_count: number;
};

type ResourceListResult =
  | { items: readonly AgentListItem[]; resource_type: 'agent' }
  | { items: readonly DatasetListItem[]; resource_type: 'dataset' }
  | { items: readonly MetricListItem[]; resource_type: 'metric' }
  | { items: readonly StoredRun[]; resource_type: 'run' }
  | { items: readonly TestListItem[]; resource_type: 'test' };

type ResourceShowResult =
  | { resource: JsonValue; resource_type: 'agent' | 'dataset' | 'metric' | 'test' }
  | { resource: RunDetail; resource_type: 'run' }
  | { resource: CaseDetail; resource_type: 'case' };

type TestCaseListResult = {
  items: readonly { folder?: string; id: string; tags?: TestCase['tags'] }[];
  resource_type: 'case';
  test_id: string;
};

type TestCaseShowResult = {
  resource: TestCase;
  resource_type: 'case';
  test_id: string;
};

type AgentTestResult = NativeAgentConnectionResult & {
  /** Run id of the saved test when the caller passed --record. */
  recorded_run_id?: string;
};

type MetricTestResult =
  | {
      executed: false;
      fixture_valid: true;
      kind: 'http' | 'judge';
      metric_id: string;
      reason: 'external_execution_not_supported';
    }
  | {
      evaluation: JsonValue;
      executed: true;
      /** Whether the metric agreed with the fixture. The command exits 1 when it did not. */
      matched: boolean;
      expected_pass: boolean;
      actual_pass: boolean;
      fixture_valid: true;
      kind: 'assertion' | 'exec';
      metric_id: string;
    };

type ApplicationCommandResult =
  | CommandResult<'agent-test', AgentTestResult>
  | CommandResult<'list', ResourceListResult>
  | CommandResult<'metric-test', MetricTestResult>
  | CommandResult<'mutation', ChangeResult>
  | CommandResult<'project-init', ProjectInitResult>
  | CommandResult<'project-show', ProjectShowResult>
  | CommandResult<'project-validate', ProjectValidateResult>
  | CommandResult<'show', ResourceShowResult>
  | CommandResult<'test-case-list', TestCaseListResult>
  | CommandResult<'test-case-show', TestCaseShowResult>;

export {
  type AgentTestResult,
  type ApplicationCommandResult,
  type CommandResult,
  type MetricTestResult,
  type ProjectInitResult,
  type ProjectShowResult,
  type ProjectValidateResult,
  type ResourceListResult,
  type ResourceShowResult,
  type TestCaseListResult,
  type TestCaseShowResult,
};
