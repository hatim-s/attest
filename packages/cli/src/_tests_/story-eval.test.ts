import { spawn } from 'node:child_process';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  evalEventSchema,
  evalEventStreamSchema,
  evalFinalResultDataSchema,
  parseWithSchemaSync,
  runComparisonSchema,
} from '@tasdiq/contracts';
import {
  createEmptyProject,
  runCommand,
  runJson,
  temporaryDirectory,
} from './support/cli-test-support.js';
import { createStoryProject, ids } from './support/story-project.js';

/** Validate the complete event stream before inspecting individual stories. */
const completedCases = (lines: string[]) =>
  parseWithSchemaSync(
    evalEventStreamSchema,
    lines.map((line) => parseWithSchemaSync(evalEventSchema, JSON.parse(line))),
  ).filter((event) => event.event === 'case_completed');

it('compares scores by turn id when a story is reordered and turns are replaced', async () => {
  const root = await createEmptyProject();
  await writeFile(
    join(root, 'echo.mjs'),
    `import { readFileSync } from 'node:fs';
const { protocol, input } = JSON.parse(readFileSync(0, 'utf8'));
console.log(JSON.stringify({ protocol, output: input }));`,
  );

  for (const args of [
    ['agent', 'add', 'echo', '--argv-json', JSON.stringify([process.execPath, './echo.mjs'])],
    ['metric', 'add', 'exact', '--preset', 'output-equals', '--value-from', '$.expected', '--yes'],
    ['test', 'add', 'talk', '--agent', 'echo', '--metric', 'exact'],
  ]) {
    const setup = await runJson(root, args);
    expect(setup.exitCode, JSON.stringify(setup.document)).toBe(0);
  }

  const addStory = async (turns: readonly string[]) => {
    const result = await runJson(root, [
      'test',
      'case',
      'add',
      'talk',
      'one',
      '--input',
      '"Hi"',
      '--expected',
      '"Hi"',
      ...turns.flatMap((id) => [
        '--turn',
        JSON.stringify({ id, input: id, expected: id === 'paint' ? 'red' : id }),
      ]),
    ]);

    expect(result.exitCode, JSON.stringify(result.document)).toBe(0);
  };

  await addStory(['paint', 'keep', 'retire']);
  const base = await runJson(root, ['eval', 'run', 'talk']);
  expect(base.exitCode).toBe(1);

  const { result } = parseWithSchemaSync(evalFinalResultDataSchema, {
    exit_code: base.exitCode,
    result: base.document,
  });

  if (!result.ok) throw new Error('Expected a saved baseline run.');
  const runId = result.result.run_id;

  expect((await runJson(root, ['test', 'case', 'remove', 'talk', 'one', '--yes'])).exitCode).toBe(
    0,
  );
  await addStory(['keep', 'paint', 'add']);
  const candidate = await runJson(root, ['eval', 'run', 'talk', '--baseline', runId]);
  expect(candidate.exitCode).toBe(1);
  expect(candidate.document).toMatchObject({
    result: {
      baseline_comparison: { baseline_run_id: runId, counts: { still_failing: 1, regressed: 0 } },
    },
  });

  const diff = await runJson(root, ['diff', runId, 'latest']);
  expect(diff.exitCode).toBe(0);

  if (!diff.document.ok) throw new Error('Expected a saved comparison.');
  const comparison = parseWithSchemaSync(runComparisonSchema, diff.document.result);
  expect(comparison.cases.map(({ case_id }) => case_id)).toEqual(['one']);
  expect(comparison.cases[0]?.metrics).toEqual([
    {
      turn_id: 'first',
      metric_id: 'exact',
      baseline_score: 1,
      candidate_score: 1,
      delta: 0,
      pass_transition: 'unchanged',
    },
    {
      turn_id: 'keep',
      metric_id: 'exact',
      baseline_score: 1,
      candidate_score: 1,
      delta: 0,
      pass_transition: 'unchanged',
    },
    {
      turn_id: 'paint',
      metric_id: 'exact',
      baseline_score: 0,
      candidate_score: 0,
      delta: 0,
      pass_transition: 'unchanged',
    },
    { turn_id: 'add', metric_id: 'exact', candidate_score: 1, pass_transition: 'gained' },
    { turn_id: 'retire', metric_id: 'exact', baseline_score: 1, pass_transition: 'lost' },
  ]);
}, 30_000);

it('scores and stores each turn before continuing, preserves a failed first turn and stops on transport error', async () => {
  const caseIds = ['repair', 'broken'];
  const root = await createStoryProject(caseIds);

  for (const id of caseIds) {
    const run = await runCommand(root, [
      'eval',
      'run',
      'refund',
      '--case',
      id,
      '--output',
      'jsonl',
    ]);

    const completed = completedCases(run.output)[0]!.data;
    const turns = completed.turn_receipts!;
    expect(run.exitCode).toBe(id === 'repair' ? 1 : 4);
    expect(completed.verdict).toBe(id === 'repair' ? 'fail' : 'error');
    expect(turns.map((turn) => turn.verdict)).toEqual(
      id === 'repair' ? ['fail', 'pass', 'pass'] : ['fail', 'error'],
    );
    const show = await runJson(root, ['show', 'run', completed.run_id]);
    expect(show.document).toMatchObject({
      result: { resource: { stories: [{ case_id: id, turn_receipts: turns }] } },
    });

    if (id === 'broken') continue;

    const prompts = [
      'Create',
      'Paint it\n\nCorrections from the previous turn:\n- Restore size',
      'Keep it',
    ];

    for (const { path, turn_index } of turns) {
      const prompt = prompts[turn_index];
      expect(JSON.parse(await readFile(join(root, path), 'utf8'))).toMatchObject({
        execution: {
          request: { case_id: id, run_id: completed.run_id, input: prompt },
          response: { artifacts: [{ content: turn_index ? 'fixed' : 'missing' }] },
        },
        metrics: ids.map((metricName) => ({ metricName, details: { prompt } })),
      });
    }
  }
}, 30_000);

it('grades only the first turn for each selected story and saves its single turn', async () => {
  const root = await createStoryProject(['repair', 'split', 'outage']);

  const run = await runCommand(root, [
    'eval',
    'run',
    'refund',
    '--case',
    'repair',
    '--case',
    'split',
    '--first-turn-only',
    '--output',
    'jsonl',
  ]);

  const completed = completedCases(run.output);

  expect(run.exitCode).toBe(1);
  expect(completed.map(({ data }) => data.case_id).sort()).toEqual(['repair', 'split']);

  for (const { data } of completed) {
    expect(await readFile(join(root, data.case_id + '.log'), 'utf8')).toBe('first\n');
    expect(data.turn_receipts).toMatchObject([
      { turn_id: 'first', turn_index: 0, verdict: 'fail' },
    ]);

    const receipt: unknown = JSON.parse(
      await readFile(join(root, data.turn_receipts![0]!.path), 'utf8'),
    );

    expect(receipt).toMatchObject({
      metrics: [
        { metricName: 'first', status: 'evaluated', pass: false },
        { metricName: 'second', status: 'evaluated', pass: data.case_id === 'split' },
      ],
    });
  }

  const show = await runJson(root, ['show', 'run', completed[0]!.data.run_id]);
  expect(show.document).toMatchObject({
    result: {
      resource: {
        first_turn_only: true,
        stories: completed.map(() => ({ turn_receipts: [{ turn_id: 'first' }] })),
      },
    },
  });
}, 30_000);

it('records a grader outage before stopping only that story and continues after split votes', async () => {
  const root = await createStoryProject(['outage', 'split']);
  const run = await runCommand(root, ['eval', 'run', 'refund', '--output', 'jsonl']);

  const completed = completedCases(run.output);
  const outage = completed.find((event) => event.data.case_id === 'outage')!.data;
  const split = completed.find((event) => event.data.case_id === 'split')!.data;

  expect(run.exitCode).toBe(4);
  expect(outage.verdict).toBe('error');
  expect(await readFile(join(root, 'outage.log'), 'utf8')).toBe('first\n');
  expect(outage.turn_receipts).toHaveLength(1);
  expect(
    JSON.parse(await readFile(join(root, outage.turn_receipts![0]!.path), 'utf8')),
  ).toMatchObject({
    verdict: 'error',
    metrics: [
      { metricName: 'first', status: 'error' },
      { metricName: 'second', status: 'evaluated', pass: true },
    ],
  });
  expect(split.turn_receipts?.map((turn) => turn.verdict)).toEqual(['fail', 'pass', 'pass']);
  expect(
    JSON.parse(await readFile(join(root, split.turn_receipts![0]!.path), 'utf8')),
  ).toMatchObject({
    metrics: [
      { status: 'evaluated', pass: false },
      { status: 'evaluated', pass: true },
    ],
  });
}, 30_000);

it('keeps structured inputs intact and applies a metric override for just one turn', async () => {
  const root = await createStoryProject(['structured', 'writer-correction']);

  const run = await runCommand(root, [
    'eval',
    'run',
    'refund',
    '--concurrency',
    '1',
    '--output',
    'jsonl',
  ]);

  expect(run.exitCode).toBe(1);
  const structured = await runJson(root, ['show', 'case', 'structured']);
  const corrected = await runJson(root, ['show', 'case', 'writer-correction']);

  expect(structured.document).toMatchObject({
    result: {
      resource: {
        turns: [
          { turn_id: 'first', metrics: [{ metric_id: 'first' }, { metric_id: 'second' }] },
          {
            turn_id: 'paint',
            input: { edit: 'paint' },
            expected: 'private-1',
            output: 'fixed',
            metrics: [{ metric_id: 'first' }, { metric_id: 'second' }],
          },
          {
            turn_id: 'keep',
            input: 'Keep it',
            metrics: [{ metric_id: 'first' }],
            generated_by: { writer: { agent_id: 'customer' }, instructions: 'Keep it' },
          },
        ],
      },
    },
  });

  // A list of cases says which turn each metric graded.
  const graded = ['first', 'paint', 'keep'].flatMap((turn_id) =>
    ['first', 'second'].map((metric_id) => ({ metric_id, turn_id })),
  );

  const shown = await runJson(root, ['show', 'run', 'latest']);
  expect(shown.document).toMatchObject({
    result: {
      resource: {
        cases: [
          { case_id: 'structured', metrics: graded.slice(0, 5) },
          { case_id: 'writer-correction', metrics: graded },
        ],
      },
    },
  });

  const started = parseWithSchemaSync(evalEventSchema, JSON.parse(run.output[0] ?? ''));

  if (started.event !== 'run_started') throw new Error('Expected the run to start.');
  await runJson(root, ['eval', 'run', 'refund', '--concurrency', '1']);
  const compared = await runJson(root, ['diff', started.data.run_id, 'latest']);
  expect(compared.document).toMatchObject({
    result: {
      cases: [
        { case_id: 'structured', metrics: graded.slice(0, 5) },
        { case_id: 'writer-correction', metrics: graded },
      ],
    },
  });

  expect(corrected.document).toMatchObject({
    result: {
      resource: {
        turns: [
          { verdict: 'fail' },
          { verdict: 'fail' },
          { input: 'Keep it Restore size', verdict: 'pass' },
        ],
      },
    },
  });
}, 30_000);

it('stores a writer error on its turn while a concurrent story passes', async () => {
  const root = await createStoryProject(['writer-broken', 'passing']);
  const run = await runCommand(root, ['eval', 'run', 'refund', '--output', 'jsonl']);
  expect(run.exitCode).toBe(4);
  const completed = completedCases(run.output);
  expect(completed.map(({ data }) => [data.case_id, data.verdict]).sort()).toEqual([
    ['passing', 'pass'],
    ['writer-broken', 'error'],
  ]);
  expect(await readFile(join(root, 'writer-broken.log'), 'utf8')).toBe('first\npaint\n');
  const failed = completed.find(({ data }) => data.case_id === 'writer-broken')?.data;
  const finalTurn = failed?.turn_receipts?.at(-1);

  expect(finalTurn).toMatchObject({ turn_id: 'keep', turn_index: 2, verdict: 'error' });

  const receipt: unknown = JSON.parse(await readFile(join(root, finalTurn!.path), 'utf8'));

  expect(receipt).toMatchObject({
    ended_by: 'writer_error',
    expected: 'private-2',
    generated: { writer: { agent_id: 'customer' } },
    error: {
      code: 'invalid_envelope',
      message: 'Turn writer customer failed for turn keep: Scripted writer outage',
    },
    diagnostics: { stderrExcerpt: 'customer model is offline\n' },
  });

  expect(receipt).not.toHaveProperty('execution.request');
  expect(receipt).not.toHaveProperty('input');
  const detail = await runJson(root, ['show', 'case', 'writer-broken']);

  expect(detail.document).toHaveProperty('result.resource.expected', 'private-2');
  expect(detail.document).not.toHaveProperty('result.resource.input');

  const reason =
    'turn "keep": invalid_envelope: Turn writer customer failed for turn keep: Scripted writer outage (stderr: customer model is offline)';

  expect(failed?.reason?.startsWith(reason)).toBe(true);
  const shown = await runCommand(root, ['show', 'case', 'writer-broken']);
  expect(shown.output.join('\n')).toMatch(
    /Turn 2 "keep": error.*\n {2}Instructions for agent customer:\n {4}Keep it/u,
  );
});

it('rejects a missing writer before dispatch and accepts the repair as a command request', async () => {
  const root = await createStoryProject(['repair'], false);

  for (const argv of [
    ['project', 'validate'],
    ['eval', 'run', 'refund'],
  ]) {
    const run = await runJson(root, argv);
    expect(run.exitCode).not.toBe(0);
    expect(run.document).toMatchObject({
      error: {
        code: 'project_invalid',
        details: { test_id: 'refund', case_id: 'repair' },
      },
    });
    expect(run.document).toHaveProperty(
      'error.hint',
      expect.stringContaining('`tasdiq test edit refund --turn-writer-model <provider/model>`'),
    );
  }

  await expect(readFile(join(root, 'repair.log'))).rejects.toHaveProperty('code', 'ENOENT');

  const firstOnly = await runCommand(root, [
    'eval',
    'run',
    'refund',
    '--first-turn-only',
    '--output',
    'jsonl',
  ]);

  expect(firstOnly.exitCode).toBe(1);
  expect(completedCases(firstOnly.output)[0]?.data.turn_receipts).toHaveLength(1);

  const edited = await runJson(root, ['test', 'edit', '--from-json', '-'], {
    stdin: JSON.stringify({
      schema: 'tasdiq.command-request',
      command: 'test.edit',
      test_id: 'refund',
      turn_writer: { agent_id: 'customer' },
    }),
  });

  expect(edited.exitCode).toBe(0);
  expect((await runJson(root, ['project', 'validate'])).exitCode).toBe(0);

  expect((await runJson(root, ['agent', 'rename', 'customer', 'shopper'])).exitCode).toBe(0);
  expect((await runJson(root, ['show', 'test', 'refund'])).document).toMatchObject({
    result: { resource: { turn_writer: { agent_id: 'shopper' } } },
  });
  expect((await runJson(root, ['agent', 'remove', 'shopper', '--yes'])).document).toMatchObject({
    error: { code: 'project_invalid', details: { dependent_test_ids: ['refund'] } },
  });
});

it('hides a value bound to the turn writer from turns recorded before the writer runs', async () => {
  const secret = 'writer-only-value-4417';
  vi.stubEnv('STORY_WRITER_KEY', secret);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const root = await createEmptyProject();

  const reply = (output: string) =>
    `console.log(JSON.stringify({ protocol: 'tasdiq.agent-invocation', output: ${output} }));`;

  await writeFile(join(root, 'agent.mjs'), reply(`'the key is ${secret}'`));
  await writeFile(join(root, 'writer.mjs'), reply(`'go on'`));
  const argv = (file: string) => JSON.stringify([process.execPath, file]);
  const turn = JSON.stringify({ id: 'next', generate: 'Go on' });

  for (const args of [
    ['agent', 'add', 'leaky', '--argv-json', argv('./agent.mjs')],
    [
      'agent',
      'add',
      'customer',
      '--argv-json',
      argv('./writer.mjs'),
      '--env',
      'KEY=STORY_WRITER_KEY',
    ],
    ['metric', 'add', 'reply', '--preset', 'output-equals', '--value-from', '$.input', '--yes'],
    [
      'test',
      'add',
      'talk',
      '--agent',
      'leaky',
      '--turn-writer-agent',
      'customer',
      '--metric',
      'reply',
    ],
    ['test', 'case', 'add', 'talk', 'one', '--input', '"Hi"', '--turn', turn],
  ]) {
    const setup = await runJson(root, args);
    expect(setup.exitCode, JSON.stringify(setup.document)).toBe(0);
  }

  const run = await runCommand(root, ['eval', 'run', 'talk', '--output', 'jsonl']);
  const [completed] = completedCases(run.output);
  const receipts = completed?.data.turn_receipts ?? [];
  expect(receipts, run.output.join('\n')).toHaveLength(2);

  for (const { path } of receipts) {
    const stored = await readFile(join(root, path), 'utf8');
    expect(stored).toContain('the key is [REDACTED]');
    expect(stored).not.toContain(secret);
  }

  const database = await readFile(join(root, '.tasdiq/runs.db'));
  expect(database.includes(secret)).toBe(false);
});

it('redacts a metric secret echoed through the next turn and keeps the corrections', async () => {
  const secret = 'story-metric-secret-4417';
  vi.stubEnv('STORY_METRIC_KEY', secret);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const root = await createEmptyProject();
  await writeFile(
    join(root, 'echo.mjs'),
    `
import { readFileSync } from 'node:fs';
const { protocol, input, story } = JSON.parse(readFileSync(0, 'utf8'));
if (story.corrections.length) throw new Error('Received duplicate corrections.');
console.log(JSON.stringify({ protocol, output: input }));`,
  );
  await writeFile(
    join(root, 'corrections.mjs'),
    `
console.log(JSON.stringify({ score: 1, pass: true,
  corrections: [{ id: 'retry', instruction: process.env.KEY }] }));`,
  );
  const argv = (file: string) => JSON.stringify([process.execPath, file]);

  for (const args of [
    ['agent', 'add', 'echo', '--argv-json', argv('./echo.mjs')],
    [
      'metric',
      'add',
      'feedback',
      '--preset',
      'command',
      '--argv-json',
      argv('./corrections.mjs'),
      '--env',
      'KEY=STORY_METRIC_KEY',
      '--yes',
    ],
    ['metric', 'add', 'exact', '--preset', 'output-equals', '--value-from', '$.expected', '--yes'],
    ['test', 'add', 'talk', '--agent', 'echo', '--metric', 'feedback', '--metric', 'exact'],
    [
      'test',
      'case',
      'add',
      'talk',
      'one',
      '--input',
      '"Hi"',
      '--expected',
      '"Hi"',
      '--turn',
      JSON.stringify({ id: 'next', input: 'Try again', expected: 'Ok' }),
    ],
  ]) {
    const setup = await runJson(root, args);
    expect(setup.exitCode, JSON.stringify(setup.document)).toBe(0);
  }

  const run = await runJson(root, ['eval', 'run', 'talk', '--junit', 'result.xml']);
  const details = await runJson(root, ['show', 'case', 'one']);
  expect(run.exitCode).toBe(1);
  expect(details.exitCode).toBe(0);

  const correction = { id: 'retry', instruction: '[REDACTED]' };
  expect(details.document).toHaveProperty('result.resource.turns.0.metrics.0.corrections', [
    correction,
  ]);
  expect(details.document).toHaveProperty('result.resource.turns.1.metrics.0.corrections', [
    correction,
  ]);

  for (const evidence of [
    JSON.stringify(run.document),
    JSON.stringify(details.document),
    await readFile(join(root, 'result.xml'), 'utf8'),
  ]) {
    expect(evidence).not.toContain(secret);
  }
});

/**
 * Breaks one hook per case: before the agent, after its second answer, or after its last grades.
 * `after_case` then waits to be killed, so a test can crash the run before the case is saved.
 */
const HOOK = `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const phase = process.argv[2];
const id = process.env.TASDIQ_CASE_ID;
if (phase === 'after_case') {
  writeFileSync(import.meta.dirname + '/hook.pid', String(process.pid));
  setInterval(() => {}, 100);
  await new Promise(() => {});
}
const log = import.meta.dirname + '/' + id + '.' + phase;
appendFileSync(log, 'x');
const calls = readFileSync(log, 'utf8').length;
const broken = { repair: ['before_case', 1], passing: ['after_agent', 2], split: ['after_evaluation', 3] }[id];
if (broken[0] === phase && broken[1] === calls) {
  console.error('fixture is gone');
  process.exit(7);
}`;

type HookPhase = 'before_case' | 'after_agent' | 'after_evaluation' | 'after_case';

const createHookedProject = async (caseIds: string[], phases: readonly HookPhase[]) => {
  const root = await createStoryProject(caseIds, true, {
    hooks: Object.fromEntries(
      phases.map((phase) => [phase, { argv: [process.execPath, './hook.mjs', phase] }]),
    ),
  });

  await writeFile(join(root, 'hook.mjs'), HOOK);

  return root;
};

const hookError = (phase: string) => ({
  code: 'case_runner_failed',
  message: `Eval ${phase} hook exited with code 7. Stderr: fixture is gone`,
});

it('keeps the turn a hook broke, with what it had by then', async () => {
  const root = await createHookedProject(
    ['repair', 'passing', 'split'],
    ['before_case', 'after_agent', 'after_evaluation'],
  );

  const run = await runCommand(root, ['eval', 'run', 'refund', '--output', 'jsonl']);
  expect(run.exitCode).toBe(4);
  expect(completedCases(run.output).map(({ data }) => data.verdict)).toEqual([
    'error',
    'error',
    'error',
  ]);

  const turnsByCase = {
    repair: [
      {
        turn_id: 'first',
        verdict: 'error',
        ended_by: 'hook_error',
        input: 'Create',
        expected: 'private-0',
        error: hookError('before_case'),
        metrics: [],
      },
    ],
    passing: [
      { turn_id: 'first', ended_by: 'output' },
      {
        turn_id: 'paint',
        verdict: 'error',
        ended_by: 'hook_error',
        input: 'Paint it',
        output: 'fixed',
        error: hookError('after_agent'),
        metrics: [],
      },
    ],
    split: [
      { turn_id: 'first', ended_by: 'output' },
      { turn_id: 'paint', ended_by: 'output' },
      {
        turn_id: 'keep',
        verdict: 'error',
        ended_by: 'hook_error',
        input: 'Keep it',
        output: 'fixed',
        error: hookError('after_evaluation'),
        metrics: [{ metric_id: 'first' }, { metric_id: 'second' }],
        generated_by: { writer: { agent_id: 'customer' } },
      },
    ],
  };

  for (const [id, turns] of Object.entries(turnsByCase)) {
    const { document } = await runJson(root, ['show', 'case', id]);
    expect(document).toMatchObject({ result: { resource: { turns } } });
  }

  // The agent logs each call here, so a hook that failed first leaves no log.
  expect(await readdir(root)).not.toContain('repair.log');
}, 30_000);

it('recovers a turn a hook broke when the run is killed before it saves the case', async () => {
  const root = await createHookedProject(['passing'], ['after_agent', 'after_case']);
  const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));

  const child = spawn(process.execPath, [cli, 'eval', 'run', 'refund', '--output', 'jsonl'], {
    cwd: root,
    env: { ...process.env, TASDIQ_HOME: await temporaryDirectory('tasdiq-story-hook-home-') },
    stdio: 'ignore',
  });

  const closed = new Promise((resolve) => child.once('close', resolve));

  const hookPid = await vi.waitFor(
    async () => {
      const pid = Number(await readFile(join(root, 'hook.pid'), 'utf8'));

      if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('Expected the hook to wait.');

      return pid;
    },
    { timeout: 15_000 },
  );

  child.kill('SIGKILL');
  await closed;
  process.kill(hookPid, 'SIGKILL');

  const shown = await runCommand(root, ['show', 'case', 'passing', '--output', 'json']);

  expect(JSON.parse(shown.output[0] ?? '')).toMatchObject({
    result: {
      resource: {
        verdict: 'error',
        error: { message: 'The run was interrupted before the story finished.' },
        turns: [
          { turn_id: 'first', ended_by: 'output' },
          {
            turn_id: 'paint',
            ended_by: 'hook_error',
            output: 'fixed',
            error: hookError('after_agent'),
          },
        ],
      },
    },
  });
}, 30_000);

it.each(['SIGINT', 'SIGKILL'] as const)(
  'keeps a finished story turn after %s',
  async (signal) => {
    const root = await createStoryProject(['passing']);
    const home = await temporaryDirectory('tasdiq-story-recovery-home-');
    const ready = join(root, 'waiting-for-second-turn');
    const source = join(root, 'agent.mjs');
    const agent = await readFile(source, 'utf8');
    await writeFile(
      source,
      agent.replace(
        'const turn = story.turn_index;',
        `
    const turn = story.turn_index;
    if (turn === 1) {
      appendFileSync(${JSON.stringify(ready)}, String(process.pid));
      setInterval(() => {}, 100);
      await new Promise(() => {});
    }
  `,
      ),
    );

    const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));

    const child = spawn(process.execPath, [cli, 'eval', 'run', 'refund', '--output', 'jsonl'], {
      cwd: root,
      env: { ...process.env, TASDIQ_HOME: home },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const finished = new Promise<number | null>((resolve, reject) => {
      child.once('close', resolve);
      child.once('error', reject);
    });

    let text = '';
    child.stdout.on('data', (chunk: Buffer) => {
      text += chunk.toString();
    });
    child.stderr.resume();
    let fixturePid: number | undefined;

    try {
      fixturePid = await vi.waitFor(
        async () => {
          const pid = Number(await readFile(ready, 'utf8'));

          if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('Expected a fixture PID.');

          return pid;
        },
        { timeout: 15_000 },
      );
      const start = parseWithSchemaSync(evalEventSchema, JSON.parse(text.split('\n')[0] ?? ''));

      if (start.event !== 'run_started') throw new Error('Expected a started eval.');

      child.kill(signal);

      if (signal === 'SIGINT') expect(await finished).toBe(130);
      else await finished;

      const shown = await runCommand(root, ['show', 'run', start.data.run_id, '--output', 'json']);

      expect(shown.exitCode).toBe(0);
      expect(JSON.parse(shown.output[0] ?? '')).toMatchObject({
        result: {
          resource: {
            status: signal === 'SIGINT' ? 'cancelled' : 'failed',
            stories: [
              {
                case_id: 'passing',
                turn_receipts: [
                  { turn_index: 0, verdict: 'pass' },
                  ...(signal === 'SIGINT' ? [{ turn_index: 1, verdict: 'error' }] : []),
                ],
              },
            ],
          },
        },
      });
    } finally {
      child.kill('SIGKILL');

      if (fixturePid !== undefined && Number.isSafeInteger(fixturePid) && fixturePid > 0) {
        try {
          process.kill(fixturePid, 'SIGKILL');
        } catch {
          // The CLI may have reaped the child during graceful cancellation.
        }
      }

      await finished;
    }
  },
  35_000,
);

it('repairs --turn values in the words of the command line', async () => {
  const root = await createEmptyProject();

  const add = async (...turns: string[]) => {
    const flags = turns.flatMap((turn) => ['--turn', turn]);
    const argv = ['test', 'case', 'add', 'talk', 'one', '--input', 'Hi', ...flags];

    return (await runJson(root, argv)).document;
  };

  const taken = '{"id":"follow-up-1","input":"ok"}';

  // The example must not repeat an id that another flag of the same line uses.
  expect(await add('bad', taken)).toHaveProperty(
    'error.hint',
    expect.stringContaining('"id":"follow-up-2"'),
  );
  expect(await add('{"id":"next","generate":5}')).toMatchObject({
    error: { message: '/generate in --turn is not valid: Expected string.', path: '--turn' },
  });
  expect(await add(taken, taken)).toMatchObject({
    error: { path: '--turn', details: { diagnostics: [{ path: '--turn' }] } },
  });
});
