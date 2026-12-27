import type {
  AgentResource,
  CaseDetail,
  CliWarning,
  DatasetResource,
  MetricResource,
  ProjectManifest,
  RunDetail,
  StoredRun,
  TestCase,
  TestResource,
  JsonValue,
} from '@attest/contracts';
import type { TabularImportResult } from '@attest/core';

import type { NativeAgentConnectionResult } from '../agent/adapter/test-native-agent.js';
import type { SemanticProjectOperation } from '../../project/transaction/index.js';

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

type ProjectInitResult = {
  committed: boolean;
  dry_run: boolean;
  next_command?: string;
  operations: readonly SemanticProjectOperation[];
  project: {
    project_id: string;
    name: string;
    root: string;
  };
  resource: MutationResource;
};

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

type AgentListItem = Pick<AgentResource, 'id' | 'name' | 'schema'> & {
  transport: AgentResource['transport']['kind'];
};

type DatasetListItem = Pick<DatasetResource, 'case_count' | 'id' | 'name' | 'schema'>;

type MetricListItem = Pick<MetricResource, 'id' | 'name' | 'schema'> & {
  kind: MetricResource['definition']['kind'];
};

type TestListItem = Pick<TestResource, 'agent_id' | 'id' | 'name' | 'schema'> & {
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
      expected_pass: boolean;
      fixture_valid: true;
      kind: 'assertion' | 'exec';
      metric_id: string;
    };

/** Names what a mutation touched. A case id is only unique inside its test. */
type MutationResource =
  | { id: string; type: 'agent' | 'dataset' | 'metric' | 'project' | 'test' }
  | { id: string; test_id: string; type: 'case' };

type MutationImportResult = Pick<
  TabularImportResult,
  'counts' | 'decisions' | 'format' | 'preview'
> & {
  source_content_hash: string;
};

type SharedDatasetPreview = {
  affected_test_ids: readonly string[];
  import: MutationImportResult | null;
  operations: readonly SemanticProjectOperation[];
  project_hash_after: string;
  project_hash_before: string;
};

type MutationResult = {
  affected_test_ids?: readonly string[];
  committed: boolean;
  dry_run: boolean;
  import?: MutationImportResult;
  definition_preview?: JsonValue;
  next_command?: string;
  notes?: readonly string[];
  operations: readonly SemanticProjectOperation[];
  resource: MutationResource;
  shared_dataset_preview?: SharedDatasetPreview;
  sync_preview?: { manifest_hash_before: string; authored_project_hash: string };
};

type ApplicationCommandResult =
  | CommandResult<'agent-test', AgentTestResult>
  | CommandResult<'list', ResourceListResult>
  | CommandResult<'metric-test', MetricTestResult>
  | CommandResult<'mutation', MutationResult>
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
  type MutationImportResult,
  type MutationResource,
  type MutationResult,
  type ProjectInitResult,
  type ProjectShowResult,
  type ProjectValidateResult,
  type ResourceListResult,
  type ResourceShowResult,
  type TestCaseListResult,
  type TestCaseShowResult,
};
