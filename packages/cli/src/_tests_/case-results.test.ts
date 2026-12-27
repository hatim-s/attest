import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

import { createEmptyProject, runCommand, runJson } from './support/cli-test-support.js';

const SECRET = 'agent-token-7f3c';

const agent = `
import { readFileSync } from 'node:fs';
const { input, protocol } = JSON.parse(readFileSync(0, 'utf8'));
if (input === 'crash') {
  console.error('rejected ' + process.env.TOKEN);
  process.exit(3);
}
console.log(JSON.stringify({ protocol, output: input }));`;

/** Two tests share one agent, and each holds a case called `shared`. The second needs a judge. */
const cases = {
  first: ['yes', 'no', 'crash', 'shared'],
  second: ['shared'],
};

const createCaseProject = async (): Promise<string> => {
  const root = await createEmptyProject();
  await writeFile(join(root, 'agent.mjs'), agent);

  const commands = [
    [
      'agent',
      'add',
      'support',
      '--argv-json',
      JSON.stringify([process.execPath, './agent.mjs']),
      '--env',
      'TOKEN=CASE_RESULTS_TOKEN',
    ],
    ['metric', 'add', 'exact', '--assert-json', '{"equals":{"path":"$.output","value":"yes"}}'],
    [
      ...['metric', 'add', 'tone', '--preset', 'judge-rubric', '--rubric', 'Polite'],
      ...['--model', 'anthropic/claude-sonnet-5'],
    ],
  ];

  for (const [testId, ids] of Object.entries(cases)) {
    const metric = testId === 'second' ? 'tone' : 'exact';
    const file = `./${testId}.json`;
    await writeFile(join(root, file), JSON.stringify(ids.map((id) => ({ id, input: id }))));
    commands.push(
      ['test', 'add', testId, '--agent', 'support', '--metric', metric],
      ['test', 'dataset', 'import', testId, file, '--as', `${testId}-cases`],
    );
  }

  for (const command of commands) {
    const setup = await runJson(root, command);
    expect(setup.exitCode, JSON.stringify(setup.document)).toBe(0);
  }

  return root;
};

afterEach(() => vi.unstubAllEnvs());

it('explains every case that did not pass, in the run and when it is read back', async () => {
  vi.stubEnv('CASE_RESULTS_TOKEN', SECRET);
  vi.stubEnv('ANTHROPIC_API_KEY', '');
  const root = await createCaseProject();

  const run = await runJson(root, ['eval', 'run', '--all', '--concurrency', '1']);
  expect(run.exitCode).toBe(4);

  expect(run.document).toMatchObject({
    ok: false,
    error: {
      message: '2 of 5 cases errored.',
      details: {
        status: 'failed',
        summary: { total_cases: 5, passed_cases: 1 },
        failing_cases: [
          {
            case_id: 'no',
            verdict: 'fail',
            metrics: [{ name: 'exact', status: 'evaluated', score: 0, pass: false }],
            reason: 'exact failed: value at $.output did not equal the expected value',
          },
          {
            case_id: 'crash',
            verdict: 'error',
            reason: 'nonzero_exit: CLI agent exited with code 3 (stderr: rejected [REDACTED])',
          },
          { test_id: 'first', case_id: 'shared', verdict: 'fail' },
          {
            test_id: 'second',
            case_id: 'shared',
            verdict: 'error',
            reason: 'tone error: judge_provider_error: ANTHROPIC_API_KEY is not set.',
          },
        ],
        omitted_failing_cases: 0,
      },
    },
  });

  // The newest run holds one sampled case, so the older cases must be found in the first run.
  const sampled = await runJson(root, ['eval', 'run', 'first', '--case', 'yes', '--sample', '1']);
  expect(sampled.document).toMatchObject({
    result: { sampled_cases: [{ test_id: 'first', case_id: 'yes' }], omitted_sampled_cases: 0 },
  });

  const latest = await runJson(root, ['show', 'run', 'latest', '--cases', 'all']);
  expect(latest.document).toMatchObject({
    result: { resource: { cases: [{ case_id: 'yes', verdict: 'pass' }], omitted_cases: 0 } },
  });

  const crash = await runJson(root, ['show', 'case', 'crash']);
  expect(crash.document).toMatchObject({
    result: {
      resource: {
        test_id: 'first',
        input: 'crash',
        error: { code: 'nonzero_exit' },
        stderr_excerpt: 'rejected [REDACTED]\n',
        expected_state: 'none',
      },
    },
  });

  const ambiguous = await runJson(root, ['show', 'case', 'shared']);
  expect(ambiguous).toMatchObject({
    exitCode: 2,
    document: { error: { path: '--test', details: { test_ids: ['first', 'second'] } } },
  });

  const chosen = await runCommand(root, ['show', 'case', 'shared', '--test', 'second']);
  expect(chosen.exitCode).toBe(0);
  expect(chosen.output.join('\n')).toContain('Case second/shared');

  const shown = JSON.stringify([run.output, crash.output]);
  expect(shown).not.toContain(SECRET);
}, 120_000);

it('names the option or command a usage error was probably after', async () => {
  const option = await runCommand(process.cwd(), ['agent', 'add', 'x', '--url', 'http://h/']);
  expect(option.exitCode).toBe(2);
  expect(option.errors.join('\n')).toContain('--native-http <url>');
  expect(option.errors.join('\n')).toContain('attest agent add --help');

  const command = await runJson(process.cwd(), ['shw']);
  expect(command.document).toMatchObject({ error: { code: 'cli_usage' } });
  expect(command.output.join('')).toContain('Did you mean `attest show`');

  const choice = await runCommand(process.cwd(), ['show', 'cases', 'x']);
  expect(choice.errors.join('\n')).toContain('Did you mean `case`');

  const swallowed = await runJson(process.cwd(), ['show', 'case', 'x', '--run']);
  expect(swallowed.document).toMatchObject({ error: { path: '--run' } });
});
