import type { JsonValue } from '@tasdiq/contracts';

type CommandExpectation = {
  argv: string[];
  artifact_documents: Record<string, Record<string, JsonValue>>;
  artifacts_absent: string[];
  artifacts_present: string[];
  command: string;
  display: string;
  error_code?: string;
  exit_code: number;
  ok: boolean;
  result_schema?: string;
  result_verdict?: string;
  result_run_id?: boolean;
  tree_changes: string[];
};

type Journey = {
  commands: CommandExpectation[];
  id: string;
  seed_files: Record<string, string>;
};

type Journeys = { journeys: Journey[]; schema: string };

const documentedJourneys: Journeys = {
  schema: 'tasdiq.acceptance.documentation',
  journeys: [
    {
      id: 'native-author-import-evaluate',
      seed_files: {
        'agent.mjs':
          "let input = '';\nprocess.stdin.setEncoding('utf8');\nfor await (const chunk of process.stdin) input += chunk;\nconst request = JSON.parse(input);\nprocess.stdout.write(\n  JSON.stringify({ protocol: 'tasdiq.agent-invocation', output: request.input }),\n);\n",
        'cases.jsonl': '{"id":"refund-basic","input":"refund policy","expected":"refund policy"}\n',
      },
      commands: [
        {
          display: 'tasdiq project init . --name support --non-interactive --output json',
          argv: [
            'project',
            'init',
            '.',
            '--name',
            'support',
            '--non-interactive',
            '--output',
            'json',
          ],
          exit_code: 0,
          ok: true,
          command: 'project.init',
          artifact_documents: {
            'tasdiq.project.json': {
              schema: 'tasdiq.project',
              name: 'support',
              resources: {
                agents: [],
                datasets: [],
                metrics: [],
                tests: [],
              },
            },
          },
          artifacts_present: ['tasdiq.project.json'],
          artifacts_absent: ['tasdiq.config.json', '.tasdiq/runs.db'],
          tree_changes: ['tasdiq.project.json'],
        },
        {
          display:
            'tasdiq agent add support --argv-json \'["node","./agent.mjs"]\' --timeout 5s --output json',
          argv: [
            'agent',
            'add',
            'support',
            '--argv-json',
            '["$NODE","./agent.mjs"]',
            '--timeout',
            '5s',
            '--output',
            'json',
          ],
          exit_code: 0,
          ok: true,
          command: 'agent.add',
          artifact_documents: {
            'tasdiq.project.json': {
              schema: 'tasdiq.project',
              name: 'support',
            },
            'tasdiq/agents/support.json': {
              schema: 'tasdiq.agent',
              id: 'support',
            },
          },
          artifacts_present: ['tasdiq/agents/support.json'],
          artifacts_absent: ['.tasdiq/runs.db'],
          tree_changes: [
            '.tasdiq/',
            '.tasdiq/.gitignore',
            '.tasdiq/transactions/',
            'tasdiq.project.json',
            'tasdiq/',
            'tasdiq/agents/',
            'tasdiq/agents/support.json',
          ],
        },
        {
          display: 'tasdiq agent test support --input \'"ping"\' --output json',
          argv: ['agent', 'test', 'support', '--input', '"ping"', '--output', 'json'],
          exit_code: 0,
          ok: true,
          command: 'agent.test',
          artifact_documents: {
            'tasdiq.project.json': {
              schema: 'tasdiq.project',
              name: 'support',
            },
            'tasdiq/agents/support.json': {
              schema: 'tasdiq.agent',
              id: 'support',
            },
          },
          artifacts_present: ['tasdiq/agents/support.json'],
          artifacts_absent: ['.tasdiq/runs.db'],
          tree_changes: [],
        },
        {
          display: 'tasdiq metric add exact --preset output-equals --output json',
          argv: ['metric', 'add', 'exact', '--preset', 'output-equals', '--output', 'json'],
          exit_code: 0,
          ok: true,
          command: 'metric.add',
          artifact_documents: {
            'tasdiq.project.json': {
              schema: 'tasdiq.project',
              name: 'support',
            },
            'tasdiq/metrics/exact.json': {
              schema: 'tasdiq.metric',
              id: 'exact',
            },
          },
          artifacts_present: ['tasdiq/metrics/exact.json'],
          artifacts_absent: ['.tasdiq/runs.db'],
          tree_changes: ['tasdiq.project.json', 'tasdiq/metrics/', 'tasdiq/metrics/exact.json'],
        },
        {
          display: 'tasdiq test add smoke --agent support --metric exact --output json',
          argv: [
            'test',
            'add',
            'smoke',
            '--agent',
            'support',
            '--metric',
            'exact',
            '--output',
            'json',
          ],
          exit_code: 0,
          ok: true,
          command: 'test.add',
          artifact_documents: {
            'tasdiq.project.json': {
              schema: 'tasdiq.project',
              name: 'support',
            },
            'tasdiq/tests/smoke.json': {
              schema: 'tasdiq.test',
              id: 'smoke',
            },
          },
          artifacts_present: ['tasdiq/tests/smoke.json'],
          artifacts_absent: ['.tasdiq/runs.db'],
          tree_changes: ['tasdiq.project.json', 'tasdiq/tests/', 'tasdiq/tests/smoke.json'],
        },
        {
          display: 'tasdiq test case import smoke ./cases.jsonl --output json',
          argv: ['test', 'case', 'import', 'smoke', './cases.jsonl', '--output', 'json'],
          exit_code: 0,
          ok: true,
          command: 'test.case.import',
          artifact_documents: {
            'tasdiq.project.json': {
              schema: 'tasdiq.project',
              name: 'support',
            },
            'tasdiq/tests/smoke.json': {
              schema: 'tasdiq.test',
              id: 'smoke',
              cases: [
                {
                  id: 'refund-basic',
                  input: 'refund policy',
                  expected: 'refund policy',
                },
              ],
            },
          },
          artifacts_present: ['tasdiq/tests/smoke.json'],
          artifacts_absent: ['.tasdiq/runs.db'],
          tree_changes: ['tasdiq.project.json', 'tasdiq/tests/smoke.json'],
        },
        {
          display: 'tasdiq eval run smoke --output json',
          argv: ['eval', 'run', 'smoke', '--output', 'json'],
          exit_code: 0,
          ok: true,
          command: 'eval.run',
          artifact_documents: {},
          artifacts_present: ['.tasdiq/runs.db'],
          artifacts_absent: ['tasdiq.config.json'],
          tree_changes: ['.tasdiq/eval-runs/', '.tasdiq/runs.db'],
          result_verdict: 'pass',
          result_run_id: true,
        },
      ],
    },
    {
      id: 'agent-discovery-and-repair',
      seed_files: {},
      commands: [
        {
          display: 'tasdiq help agent add --output json',
          argv: ['help', 'agent', 'add', '--output', 'json'],
          exit_code: 0,
          ok: true,
          command: 'help',
          result_schema: 'tasdiq.cli-help',
          artifact_documents: {},
          artifacts_present: [],
          artifacts_absent: ['tasdiq.project.json', '.tasdiq/runs.db'],
          tree_changes: [],
        },
        {
          display: 'tasdiq schema print tasdiq.command-request --output json',
          argv: ['schema', 'print', 'tasdiq.command-request', '--output', 'json'],
          exit_code: 0,
          ok: true,
          command: 'schema.print',
          artifact_documents: {},
          artifacts_present: [],
          artifacts_absent: ['tasdiq.project.json', '.tasdiq/runs.db'],
          tree_changes: [],
        },
        {
          display: 'tasdiq errors --output json',
          argv: ['errors', '--output', 'json'],
          exit_code: 0,
          ok: true,
          command: 'errors',
          result_schema: 'tasdiq.cli-errors',
          artifact_documents: {},
          artifacts_present: [],
          artifacts_absent: ['tasdiq.project.json', '.tasdiq/runs.db'],
          tree_changes: [],
        },
        {
          display: 'tasdiq project init . --name repair --non-interactive --output json',
          argv: [
            'project',
            'init',
            '.',
            '--name',
            'repair',
            '--non-interactive',
            '--output',
            'json',
          ],
          exit_code: 0,
          ok: true,
          command: 'project.init',
          artifact_documents: {
            'tasdiq.project.json': {
              schema: 'tasdiq.project',
              name: 'repair',
              resources: {
                agents: [],
                datasets: [],
                metrics: [],
                tests: [],
              },
            },
          },
          artifacts_present: ['tasdiq.project.json'],
          artifacts_absent: ['.tasdiq/runs.db'],
          tree_changes: ['tasdiq.project.json'],
        },
        {
          display: 'tasdiq agent add incomplete --output json',
          argv: ['agent', 'add', 'incomplete', '--output', 'json'],
          exit_code: 2,
          ok: false,
          command: 'agent.add',
          error_code: 'cli_missing_input',
          artifact_documents: {
            'tasdiq.project.json': {
              schema: 'tasdiq.project',
              name: 'repair',
              resources: {
                agents: [],
                datasets: [],
                metrics: [],
                tests: [],
              },
            },
          },
          artifacts_present: ['tasdiq.project.json'],
          artifacts_absent: ['tasdiq/agents/incomplete.json', '.tasdiq/runs.db'],
          tree_changes: [],
        },
      ],
    },
  ],
} satisfies Journeys;

export { documentedJourneys, type CommandExpectation, type Journey };
