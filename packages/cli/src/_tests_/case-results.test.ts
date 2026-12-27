import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseWithSchemaSync, stripStruct } from '@attest/contracts';
import * as Schema from 'effect/Schema';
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
// The second case ends after later ones, so completion order differs from selected order.
if (input === 'no') await new Promise((resolve) => setTimeout(resolve, 1500));
// An invalid trace is dropped with a warning, and the answer still counts.
console.log(JSON.stringify({ protocol, output: input, trace: input === 'no' ? {} : undefined }));`;

const script = `throw new TypeError('no rubric for ' + process.env.TOKEN);`;

/** Three tests share one agent. Two hold a case called `shared`, and each has its own metric. */
const cases = {
  first: ['yes', 'no', 'crash', 'shared'],
  second: ['shared'],
  third: ['scripted'],
};

const metrics = { first: 'exact', second: 'tone', third: 'script' };

const createCaseProject = async (): Promise<string> => {
  const root = await createEmptyProject();
  await writeFile(join(root, 'agent.mjs'), agent);
  await writeFile(join(root, 'script.mjs'), script);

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
    [
      ...['metric', 'add', 'script', '--preset', 'command', '--yes', '--argv-json'],
      ...[JSON.stringify([process.execPath, './script.mjs']), '--env', 'TOKEN=CASE_RESULTS_TOKEN'],
    ],
  ];

  for (const testId of ['first', 'second', 'third'] as const) {
    const ids = cases[testId];
    const file = `./${testId}.json`;
    await writeFile(join(root, file), JSON.stringify(ids.map((id) => ({ id, input: id }))));
    commands.push(
      ['test', 'add', testId, '--agent', 'support', '--metric', metrics[testId]],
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

  const run = await runJson(root, ['eval', 'run', '--all', '--concurrency', '2']);
  expect(run.exitCode).toBe(4);

  expect(run.document).toMatchObject({
    ok: false,
    error: {
      message: '3 of 6 cases errored.',
      details: {
        status: 'failed',
        summary: { total_cases: 6, passed_cases: 1 },
        failing_cases: [
          {
            case_id: 'no',
            verdict: 'fail',
            input_excerpt: 'no',
            metrics: [{ metric_id: 'exact', status: 'evaluated', score: 0, pass: false }],
            reason: 'exact failed: expected "yes", got "no"',
          },
          {
            case_id: 'crash',
            verdict: 'error',
            metrics: [{ metric_id: 'exact', status: 'error', kind: 'skipped_no_output' }],
            reason: 'nonzero_exit: CLI agent exited with code 3 (stderr: rejected [REDACTED])',
          },
          { test_id: 'first', case_id: 'shared', verdict: 'fail' },
          {
            test_id: 'second',
            case_id: 'shared',
            verdict: 'error',
            reason:
              'tone error: missing_credentials: ANTHROPIC_API_KEY is not set. Set it in the environment that runs Attest.',
          },
          {
            test_id: 'third',
            case_id: 'scripted',
            verdict: 'error',
            reason:
              'script error: exec_nonzero_exit: Metric command exited with code 1. (stderr: TypeError: no rubric for [REDACTED])',
          },
        ],
        omitted_failing_cases: 0,
      },
    },
  });

  const listed = await runCommand(root, ['show', 'run', 'latest']);
  const lines = listed.output.join('\n').split('\n');
  const errorLine = (caseId: string) => lines.find((line) => line.includes(`/${caseId}  `));

  // The list keeps the selected order, and the crash line blames the agent alone.
  expect(lines.flatMap((line) => /^ {2}(?:FAIL|ERROR) +(\S+)/u.exec(line)?.[1] ?? [])).toEqual([
    'first/no',
    'first/crash',
    'first/shared',
    'second/shared',
    'third/scripted',
  ]);
  expect(errorLine('crash')).toContain('first/crash  nonzero_exit');
  expect(lines).toContain('         input: crash');
  expect(errorLine('scripted')).toContain('third/scripted  [script error]  script error');

  const scripted = await runCommand(root, ['show', 'case', 'scripted']);
  expect(scripted.output.join('\n')).toContain('TypeError: no rubric for [REDACTED]\n');

  // The newest run holds one sampled case, so the older cases must be found in the first run.
  const sampled = await runJson(root, ['eval', 'run', 'first', '--case', 'yes', '--sample', '1']);
  expect(sampled.document).toMatchObject({
    result: { sampled_cases: [{ test_id: 'first', case_id: 'yes' }], omitted_sampled_cases: 0 },
  });

  const runs = await runJson(root, ['list', 'runs']);
  expect(runs.document).toMatchObject({
    result: { items: [{ test_ids: ['first'] }, { test_ids: ['first', 'second', 'third'] }] },
  });
  expect((await runCommand(root, ['list', 'runs'])).output.join('\n')).toMatch(
    /^ {2}\S+ {2}completed {2}\S+Z {2}first\n {2}\S+ {2}failed {2}\S+Z {2}first, second, third$/u,
  );

  const latest = await runJson(root, ['show', 'run', 'latest', '--cases', 'all']);
  expect(latest.document).toMatchObject({
    result: {
      resource: {
        cases: [{ case_id: 'yes', input_excerpt: 'yes', verdict: 'pass' }],
        omitted_cases: 0,
      },
    },
  });

  const crash = await runJson(root, ['show', 'case', 'crash']);
  expect(crash.document).toMatchObject({
    result: {
      resource: {
        test_id: 'first',
        input: 'crash',
        error: { code: 'nonzero_exit' },
        stderr_excerpt: 'rejected [REDACTED]\n',
        warnings: [],
      },
    },
  });

  const warned = await runJson(root, ['show', 'case', 'no']);
  expect(warned.document).toMatchObject({
    result: { resource: { output: 'no', warnings: [{ code: 'invalid_trace', path: 'trace' }] } },
  });

  const ambiguous = await runJson(root, ['show', 'case', 'shared']);
  expect(ambiguous).toMatchObject({
    exitCode: 2,
    document: { error: { path: '--test', details: { test_ids: ['first', 'second'] } } },
  });

  const chosen = await runCommand(root, ['show', 'case', 'shared', '--test', 'second']);
  expect(chosen.exitCode).toBe(0);
  expect(chosen.output.join('\n')).toContain('Case second/shared');

  const shown = JSON.stringify([run.output, listed.output, crash.output, scripted.output]);
  expect(shown).not.toContain(SECRET);
}, 120_000);

const addAnswer = (expected: string) => [
  ...['test', 'case', 'add', 'first', 'answer', '--input', '"yes"'],
  ...['--expected', JSON.stringify(expected)],
];

/** One test with one direct case, which passes. */
const createAnswerProject = async (): Promise<string> => {
  const root = await createEmptyProject();
  await writeFile(join(root, 'agent.mjs'), agent);

  const argv = JSON.stringify([process.execPath, './agent.mjs']);

  const steps = [
    ['agent', 'add', 'support', '--argv-json', argv],
    ['metric', 'add', 'exact', '--assert-json', '{"equals":{"path":"$.output","value":"yes"}}'],
    ['test', 'add', 'first', '--agent', 'support', '--metric', 'exact'],
    addAnswer('authored-before'),
  ];

  for (const step of steps) {
    const result = await runJson(root, step);
    expect(result.exitCode, JSON.stringify(result.document)).toBe(0);
  }

  return root;
};

it('prints the recorded expected value after the authored case changes', async () => {
  const root = await createAnswerProject();
  await runJson(root, ['eval', 'run', 'first']);

  expect((await runJson(root, ['show', 'case', 'answer'])).document).toMatchObject({
    result: { resource: { warnings: [], expected: 'authored-before' } },
  });

  await runJson(root, ['test', 'case', 'remove', 'first', 'answer', '--yes']);
  await runJson(root, addAnswer('authored-after'));

  const changed = await runJson(root, ['show', 'case', 'answer']);
  expect(changed.document).toMatchObject({
    result: {
      resource: {
        input: 'yes',
        warnings: [],
        expected: 'authored-before',
      },
    },
  });
  expect(changed.output.join('')).not.toContain('authored-after');
}, 60_000);

it('compares a run with the baseline it was given', async () => {
  const root = await createAnswerProject();
  await runJson(root, ['eval', 'run', 'first']);

  const latest = await runJson(root, ['show', 'run', 'latest']);

  const { result } = parseWithSchemaSync(
    stripStruct({
      result: stripStruct({ resource: stripStruct({ run_id: Schema.String }) }),
    }),
    latest.document,
  );

  const baseline = result.resource.run_id;
  await writeFile(join(root, 'agent.mjs'), agent.replace('output: input', "output: 'changed'"));

  const run = await runCommand(root, ['eval', 'run', 'first', '--baseline', baseline]);
  const printed = run.output.join('\n');
  expect(run.exitCode).toBe(1);
  expect(printed).toContain(
    `Compared with ${baseline}: 1 regressed, 0 fixed\n  regressed: first/answer\n`,
  );
  expect(printed).not.toContain('--baseline latest');

  const compared = await runCommand(root, ['diff', baseline, 'latest']);
  expect(compared.output.join('\n')).toMatch(
    /^Diff \w{26} → \w{26}: 1 regressed, 0 fixed\n {2}regressed: first\/answer\n {2}pass rate/u,
  );

  const same = await runJson(root, ['diff', 'latest', 'latest']);
  expect(same.document).toMatchObject({
    error: { code: 'cli_usage', path: '<candidate-run-id>' },
  });

  await writeFile(join(root, 'agent.mjs'), 'process.exit(1);');
  const errored = await runJson(root, ['eval', 'run', 'first', '--baseline', baseline]);
  expect(errored.document).toMatchObject({
    error: {
      details: {
        baseline_comparison: {
          baseline_run_id: baseline,
          counts: { regressed: 1 },
          newly_errored_count: 1,
          regressed_cases: [{ test_id: 'first', case_id: 'answer' }],
        },
      },
    },
  });
}, 60_000);

it('shows the sample and its seed, which repeat the run', async () => {
  const root = await createAnswerProject();
  const argv = ['eval', 'run', '--all', '--sample', '1', '--seed', 'monday'];
  await runJson(root, argv);
  const sample = { count: 1, seed: 'monday', algorithm: 'hash-rank-v1' };

  expect((await runJson(root, ['show', 'run', 'latest'])).document).toMatchObject({
    result: { resource: { selection: { selected_cases: 1, sample } } },
  });
  expect((await runCommand(root, ['show', 'run', 'latest'])).output.join('\n')).toContain(
    '  sample: 1 case, seed monday',
  );
});

it('says which field is too long', async () => {
  const root = await createAnswerProject();
  const long = 'a'.repeat(201);

  const added = await runCommand(root, ['test', 'case', 'add', 'first', long, '--input', '1']);

  expect(added.exitCode).toBe(2);
  expect(added.errors.join('\n')).toContain('<case-id>: must have at most 200 characters');

  await writeFile(join(root, 'long.json'), JSON.stringify([{ id: long, input: 1 }]));

  const imported = await runCommand(root, [
    ...['test', 'dataset', 'import', 'first', './long.json', '--as', 'long'],
  ]);

  expect(imported.exitCode).toBe(2);
  expect(imported.errors.join('\n')).toContain('must have at most 200 characters');

  for (const [flag, value] of [
    ['--seed', long],
    ['--concurrency', '9999'],
    ['--junit', ''],
  ] as const) {
    const run = await runJson(root, ['eval', 'run', 'first', '--sample', '1', flag, value]);

    expect(run.document).toMatchObject({ error: { code: 'cli_usage', path: flag } });
    expect(run.document).toHaveProperty(
      'error.message',
      expect.stringMatching(new RegExp(`^${flag} is not valid: `, 'u')),
    );
  }
}, 60_000);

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
