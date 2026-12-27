import type {
  ChangeResult,
  CliWarning,
  ImportSummary,
  SemanticOperation,
  StoredRun,
} from '@tasdiq/contracts';
import type {
  ApplicationCommandResult,
  ResourceListResult,
  ResourceShowResult,
} from '@tasdiq/local';

import { createCliSuccessResult, serializeCliResult } from '../../output/cli-protocol.js';
import { toTerminalBlock, toTerminalLine } from './terminal-text.js';
import { renderCaseDetail } from '../../output/render-case-detail.js';
import { renderRun } from '../../output/render-run.js';

type MutationCommandResult = Extract<ApplicationCommandResult, { operation: 'mutation' }>;

const renderOperation = (operation: SemanticOperation): string[] => [
  `  ${operation.op} ${operation.resource.type} ${operation.resource.id}${operation.previous_id === undefined ? '' : ` from ${operation.previous_id}`}`,
  ...operation.changes.map(({ change, path }) => `    ${change} ${path || '/'}`),
  ...operation.references_added.map(
    ({ id, path, type }) => `    reference added: ${type} ${id} at ${path}`,
  ),
  ...operation.references_removed.map(
    ({ id, path, type }) => `    reference removed: ${type} ${id} at ${path}`,
  ),
];

const renderImport = (result: ImportSummary, includePreview: boolean): string[] => {
  const counts = `Import: read ${result.counts.read}, inserted ${result.counts.inserted}, updated ${result.counts.updated}, skipped ${result.counts.skipped}.`;

  if (!includePreview) return [counts];
  const rows = result.preview.map((row) => `  ${JSON.stringify(row)}`);

  return [
    counts,
    'Redacted normalized preview (up to 5 rows):',
    ...(rows.length === 0 ? ['  <empty>'] : rows),
  ];
};

/** One warning, and the way to repair it when there is one. */
const renderWarning = ({ hint, message }: CliWarning): string[] => [
  `Warning: ${toTerminalBlock(message)}`,
  ...(hint === undefined ? [] : [`Hint: ${toTerminalBlock(hint)}`]),
];

/** What each authoring verb does to the resource it names, before and after the change. */
const MUTATION_VERBS = new Map([
  ['add', ['add', 'Added']],
  ['import', ['import', 'Imported']],
  ['replace', ['replace', 'Replaced']],
  ['remove', ['remove', 'Removed']],
  ['rename', ['rename', 'Renamed']],
  ['attach', ['attach', 'Attached']],
  ['detach', ['detach', 'Detached']],
  ['edit', ['edit', 'Edited']],
  ['sync', ['sync', 'Synced']],
]);

/** `add --replace` and `import --replace` find the agent or metric in the project already. */
const isReplacement = (verb: string, { operations, resource }: ChangeResult): boolean =>
  ['add', 'import'].includes(verb) &&
  ['agent', 'metric'].includes(resource.type) &&
  !operations.some(({ op }) => op === 'add');

/** Says what happened to which resource, such as `Renamed agent bot to helper.` */
const mutationHeader = (command: string, result: ChangeResult) => {
  const { dry_run, operations, resource } = result;
  const verb = command.slice(command.lastIndexOf('.') + 1);

  const [planned = 'update', done = 'Updated'] =
    MUTATION_VERBS.get(isReplacement(verb, result) ? 'replace' : verb) ?? [];

  const previousId = operations.find(
    (operation) => operation.resource.id === resource.id && operation.op === 'rename',
  )?.previous_id;

  const name = previousId === undefined ? resource.id : `${previousId} to ${resource.id}`;
  const owner = resource.type === 'case' ? ` in test ${resource.test_id}` : '';
  const cases = command === 'test.case.import' ? 'cases into ' : '';
  const target = `${cases}${resource.type} ${name}${owner}`;

  return dry_run ? `Dry run: would ${planned} ${target}.` : `${done} ${target}.`;
};

/** Renders any mutation as a header, its import and preview details, and the semantic diff. */
const renderMutation = (
  command: string,
  result: Omit<ChangeResult, 'shared_dataset_preview'>,
  projectHash: string | null | undefined,
  warnings: readonly CliWarning[] = [],
): string => {
  const operations = result.operations.flatMap(renderOperation);

  const lines = [
    mutationHeader(command, result),
    ...(result.notes ?? []).map((note) => `Note: ${toTerminalBlock(note)}`),
    ...warnings.flatMap(renderWarning),
    ...(result.sync_preview === undefined
      ? []
      : [
          `Manifest hash before: ${result.sync_preview.manifest_hash_before}`,
          `Authored project hash: ${result.sync_preview.authored_project_hash}`,
        ]),
    ...(result.affected_test_ids === undefined
      ? []
      : [`Affected tests: ${result.affected_test_ids.join(', ')}.`]),
    ...(result.import === undefined ? [] : renderImport(result.import, result.dry_run)),
    ...(result.definition_preview === undefined
      ? []
      : [`Redacted definition preview: ${JSON.stringify(result.definition_preview)}`]),
    'Semantic diff:',
    ...(operations.length === 0 ? ['  no semantic changes'] : operations),
  ];

  if (result.dry_run) lines.push('Next: remove `--dry-run` to apply these changes.');

  if (projectHash !== undefined && projectHash !== null) lines.push(`Project hash: ${projectHash}`);

  if (!result.dry_run && result.next_command !== undefined) {
    lines.push(`Next: ${result.next_command}`);
  }

  return lines.join('\n');
};

/** Shows the mandatory shared-dataset preview ahead of the confirmed update it led to. */
const renderMutationResult = (
  command: string,
  { projectHashAfter: projectHash, result, warnings }: MutationCommandResult,
): string => {
  const { shared_dataset_preview: preview, ...confirmed } = result;

  if (preview === undefined) return renderMutation(command, confirmed, projectHash, warnings);

  const previewResult = {
    ...confirmed,
    affected_test_ids: preview.affected_test_ids,
    committed: false,
    dry_run: true,
    import: preview.import ?? undefined,
    operations: preview.operations,
  };

  return [
    'Shared dataset update preview:',
    renderMutation(command, previewResult, preview.project_hash_after),
    'Confirmed shared dataset update:',
    renderMutation(command, confirmed, projectHash, warnings),
  ].join('\n\n');
};

/** Most tests a line of the run list names. */
const LISTED_TEST_LIMIT = 5;

/** One stored run: how it ended, when it started and the tests it covered. */
const renderRunLine = ({
  created_at,
  run_id: id,
  status,
  test_ids: tests = [],
}: StoredRun): string => {
  const omitted = tests.length - LISTED_TEST_LIMIT;
  const names = tests.slice(0, LISTED_TEST_LIMIT).join(', ');

  return `  ${id}  ${status}  ${created_at}  ${names}${omitted > 0 ? `, and ${omitted} more` : ''}`.trimEnd();
};

/** Lists ids and names only; JSON output keeps every list field. */
const renderResourceList = (result: ResourceListResult): string => {
  if (result.items.length === 0) return `No ${result.resource_type}s.`;

  switch (result.resource_type) {
    case 'agent':
    case 'dataset':
    case 'metric':
    case 'test':
      return result.items.map(({ id, name }) => `  ${id}  ${toTerminalLine(name)}`).join('\n');
    case 'run':
      return result.items.map(renderRunLine).join('\n');
    default: {
      result satisfies never;
      throw new Error('Unsupported resource list.');
    }
  }
};

const renderShownResource = (result: ResourceShowResult): string => {
  switch (result.resource_type) {
    case 'run':
      return renderRun(result.resource);
    case 'case':
      return renderCaseDetail(result.resource);
    case 'agent':
    case 'dataset':
    case 'metric':
    case 'test':
      return JSON.stringify(result.resource, undefined, 2);
  }
};

/** Shortens an agent's text for a person. JSON output keeps all of it. */
const shortenPreview = (text: string): string =>
  text.length > 400 ? `${text.slice(0, 400)} [truncated]` : text;

/** Shows the answer and warnings of `agent test`. */
const renderAgentTestResult = ({
  agent_id: agentId,
  recorded_run_id: recordedRunId,
  response,
  warnings,
}: Extract<ApplicationCommandResult, { operation: 'agent-test' }>['result']): string => {
  const lines =
    response.error !== undefined
      ? [
          `Agent ${agentId} returned an error response.`,
          `Agent error: ${shortenPreview(JSON.stringify(response.error.message))}`,
        ]
      : [
          `Agent ${agentId} passed the test.`,
          `Output: ${shortenPreview(JSON.stringify(response.output))}`,
        ];

  for (const warning of warnings) lines.push(`Warning: ${shortenPreview(warning.message)}`);

  if (recordedRunId !== undefined) lines.push(`Recorded run: ${recordedRunId}`);

  return lines.join('\n');
};

const renderHumanCommandResult = (
  command: string,
  commandResult: ApplicationCommandResult,
): string => {
  switch (commandResult.operation) {
    case 'project-init': {
      const { dry_run: dryRun, next_command: next, project } = commandResult.result;

      return `${dryRun ? 'Dry run: would initialize' : 'Initialized'} Tasdiq project "${toTerminalLine(project.name)}" in ${toTerminalLine(project.root)}.\nProject hash: ${commandResult.projectHashAfter ?? ''}${next === undefined ? '' : `\nNext: ${next}`}`;
    }

    case 'project-show': {
      const { project, project_hash: projectHash, root } = commandResult.result;

      return [
        `Project ${toTerminalLine(project.name)}`,
        `  id: ${project.project_id}`,
        `  root: ${toTerminalLine(root)}`,
        `  hash: ${projectHash}`,
        `  agents: ${project.resources.agents.length}`,
        `  tests: ${project.resources.tests.length}`,
        `  datasets: ${project.resources.datasets.length}`,
        `  metrics: ${project.resources.metrics.length}`,
      ].join('\n');
    }

    case 'project-validate': {
      const { counts, project_hash: projectHash } = commandResult.result;

      return `Project is valid.\nHash: ${projectHash}\nResources: ${counts.agents} agents, ${counts.tests} tests, ${counts.datasets} datasets, ${counts.metrics} metrics`;
    }

    case 'list':
      return renderResourceList(commandResult.result);
    case 'test-case-list': {
      const { items } = commandResult.result;

      if (items.length === 0) return 'No direct cases.';

      return items.map((item) => `  ${item.id}`).join('\n');
    }

    case 'show':
      return renderShownResource(commandResult.result);
    case 'test-case-show':
      return JSON.stringify(commandResult.result.resource, undefined, 2);
    case 'agent-test':
      return renderAgentTestResult(commandResult.result);
    case 'metric-test': {
      const result = commandResult.result;

      if (!result.executed)
        return `Metric ${result.metric_id} fixture is valid; ${result.kind} execution was not started.`;

      return result.matched
        ? `Metric ${result.metric_id} matched expected_pass=${result.expected_pass}.`
        : [
            `Metric ${result.metric_id} did not match expected_pass=${result.expected_pass}.`,
            `Evaluation: ${toTerminalLine(JSON.stringify(result.evaluation))}`,
            'Repair the metric, or the expected_pass value of the fixture.',
          ].join('\n');
    }

    case 'mutation':
      return renderMutationResult(command, commandResult);
    default: {
      commandResult satisfies never;
      throw new Error('Unsupported command result.');
    }
  }
};

/**
 * Renders a result that carries no project hashes as one JSON document or human text. Warnings are
 * only in the JSON document, so a command that has some prints them for a person itself.
 */
const renderResult = <TResult>(
  command: string,
  output: 'human' | 'json',
  result: TResult,
  renderHuman: (result: TResult) => string,
  warnings?: CliWarning[],
): string =>
  output === 'json'
    ? serializeCliResult(createCliSuccessResult(command, result, { warnings }))
    : renderHuman(result);

/** Renders a local command result, with its project hashes, as JSON or human text. */
const renderCommandResult = (
  command: string,
  output: 'human' | 'json',
  commandResult: ApplicationCommandResult,
): string =>
  output === 'json'
    ? serializeCliResult(createCliSuccessResult(command, commandResult.result, commandResult))
    : [
        renderHumanCommandResult(command, commandResult),
        // A mutation prints its warnings above the diff they are about.
        ...(commandResult.operation === 'mutation' ? [] : (commandResult.warnings ?? [])).flatMap(
          renderWarning,
        ),
      ].join('\n');

export { renderCommandResult, renderResult };
