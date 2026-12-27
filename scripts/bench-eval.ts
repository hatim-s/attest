/**
 * End-to-end wall-clock benchmark for `attest eval run`.
 *
 * Builds a throwaway project in a temp dir with one `/bin/echo` agent and three
 * assertion metrics, then times the built CLI. Prints one JSON object on stdout
 * and a short table on stderr. Run `bun run build` first.
 *
 * Usage: bun scripts/bench-eval.ts [--cases 200] [--runs 3] [--concurrency <n>]
 */
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { evalEventSchema, parseWithSchema } from '../packages/contracts/src/index.js';

const CLI = resolve(import.meta.dirname, '../packages/cli/dist/cli.js');

const TEST_ID = 'bench';

// Bound the whole benchmark so a stalled fixture cannot hold the harness open.
const RUN_TIMEOUT = '30m';

const AGENT_OUTPUT = 'ok';

// The cheapest valid native agent: one exec, no interpreter, fixed response.
const AGENT_ARGV = [
  '/bin/echo',
  JSON.stringify({ protocol: 'attest.agent-invocation', output: AGENT_OUTPUT }),
];

const METRICS: ReadonlyArray<{ readonly id: string; readonly flags: readonly string[] }> = [
  {
    id: 'exact',
    flags: ['--preset', 'output-equals', '--value', JSON.stringify(AGENT_OUTPUT)],
  },
  {
    id: 'contains',
    flags: ['--preset', 'output-contains', '--value', JSON.stringify(AGENT_OUTPUT.slice(0, 1))],
  },
  { id: 'pattern', flags: ['--pattern', `^${AGENT_OUTPUT}$`] },
];

const SIGNAL_EXIT_CODES = { SIGINT: 130, SIGTERM: 143 } as const;

type Stats = { readonly min_ms: number; readonly median_ms: number; readonly samples_ms: number[] };

type CliRun = {
  readonly ms: number;
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
};

/** Where CLI calls run: the project directory and an environment whose `ATTEST_HOME` is private. */
type CliContext = { readonly cwd: string; readonly env: NodeJS.ProcessEnv };

type EvalEvent = typeof evalEventSchema.Type;

type TimedEval = { readonly ms: number; readonly concurrency: number };

// The CLI child that is running now, so a signal handler can stop it before deleting its files.
let activeChild: ChildProcess | undefined;

/** Runs the CLI with node and resolves with its wall-clock milliseconds and output. */
function runCli(args: readonly string[], context: CliContext): Promise<CliRun> {
  const start = performance.now();
  const child = spawn('node', [CLI, ...args], { cwd: context.cwd, env: context.env });
  activeChild = child;
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
  child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));

  return new Promise((resolveRun, rejectRun) => {
    child.once('error', rejectRun);

    child.once('close', (status) => {
      activeChild = undefined;

      resolveRun({
        ms: performance.now() - start,
        status,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      });
    });
  });
}

/** Runs the CLI and throws with its output on a non-zero exit. */
async function runCliOk(args: readonly string[], context: CliContext): Promise<CliRun> {
  const run = await runCli(args, context);

  if (run.status !== 0)
    throw new Error(`attest ${args.join(' ')} exited ${run.status}\n${run.stderr}${run.stdout}`);

  return run;
}

/** Creates a project with the bench agent, metrics and `cases` cases in `context.cwd`. */
async function createProject(context: CliContext, cases: number): Promise<void> {
  mkdirSync(context.cwd, { recursive: true });
  const json = ['--output', 'json'];
  await runCliOk(
    ['project', 'init', '.', '--name', 'bench', '--non-interactive', ...json],
    context,
  );
  const argv = JSON.stringify(AGENT_ARGV);
  await runCliOk(
    ['agent', 'add', 'echo', '--argv-json', argv, '--timeout', '10s', ...json],
    context,
  );

  for (const { id, flags } of METRICS) {
    await runCliOk(['metric', 'add', id, ...flags, ...json], context);
  }

  const metricFlags = METRICS.flatMap(({ id }) => ['--metric', id]);
  await runCliOk(['test', 'add', TEST_ID, '--agent', 'echo', ...metricFlags, ...json], context);

  const lines = Array.from({ length: cases }, (_, i) =>
    JSON.stringify({ id: `case-${i}`, input: `question ${i}`, expected: AGENT_OUTPUT }),
  );

  writeFileSync(join(context.cwd, 'cases.jsonl'), `${lines.join('\n')}\n`);
  await runCliOk(['test', 'case', 'import', TEST_ID, './cases.jsonl', ...json], context);
}

/** Decodes JSONL stdout into eval events; a line that is not one reports the whole CLI run. */
function decodeEvents(run: CliRun): EvalEvent[] {
  return run.stdout
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      let candidate: unknown;

      try {
        candidate = JSON.parse(line);
      } catch {
        candidate = undefined;
      }

      const decoded = parseWithSchema(evalEventSchema, candidate);

      if (!decoded.ok) {
        throw new Error(
          `eval exited ${run.status} with an unreadable event line: ${line}\n${run.stderr}${run.stdout}`,
        );
      }

      return decoded.value;
    });
}

/**
 * Runs one eval with JSONL output against a fresh run database. Returns the wall-clock time and
 * the concurrency the CLI resolved; throws with every non-passing event if any case did not pass.
 */
async function timeEval(
  context: CliContext,
  cases: number,
  concurrency: string | undefined,
): Promise<TimedEval> {
  rmSync(join(context.cwd, '.attest'), { recursive: true, force: true });
  const extra = concurrency === undefined ? [] : ['--concurrency', concurrency];

  const run = await runCli(
    ['eval', 'run', TEST_ID, '--timeout', RUN_TIMEOUT, '--output', 'jsonl', ...extra],
    context,
  );

  const events = decodeEvents(run);
  let started: number | undefined;
  let passed = false;

  for (const e of events) {
    if (e.event === 'run_started') started = e.data.concurrency;

    if (e.event === 'run_completed') {
      passed = e.data.summary.total_cases === cases && e.data.summary.passed_cases === cases;
    }
  }

  if (run.status !== 0 || !passed) {
    // Keep failures readable at 1000 cases: drop case starts and passing completions.
    const notable = events.filter(
      (e) =>
        e.event !== 'case_started' && !(e.event === 'case_completed' && e.data.verdict === 'pass'),
    );

    throw new Error(
      `eval exited ${run.status} with ${cases} cases\n${run.stderr}${notable.map((e) => JSON.stringify(e)).join('\n')}`,
    );
  }

  if (started === undefined) throw new Error('eval output had no run_started event');

  return { ms: run.ms, concurrency: started };
}

/** Removes the temp root and exits with the conventional code when the benchmark is interrupted. */
function cleanUpOnSignal(root: string): void {
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      activeChild?.kill('SIGKILL');
      rmSync(root, { recursive: true, force: true });
      process.exit(SIGNAL_EXIT_CODES[signal]);
    });
  }
}

/** Repeats `fn` `runs` times in sequence and returns min, median and every sample. */
async function measure(runs: number, fn: () => Promise<number>): Promise<Stats> {
  const samples: number[] = [];

  for (let i = 0; i < runs; i++) samples.push(Math.round(await fn()));
  const sorted = [...samples].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);

  const median =
    sorted.length % 2 === 1 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);

  return { min_ms: sorted[0]!, median_ms: median, samples_ms: samples };
}

/** Parses flags, runs the benchmark, prints JSON to stdout and a table to stderr. */
async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      cases: { type: 'string', default: '200' },
      runs: { type: 'string', default: '3' },
      concurrency: { type: 'string' },
    },
  });

  const cases = Number(values.cases);
  const runs = Number(values.runs);

  if (!Number.isInteger(cases) || cases < 1 || !Number.isInteger(runs) || runs < 1) {
    throw new Error('--cases and --runs must be positive integers');
  }

  const root = mkdtempSync(join(tmpdir(), 'attest-bench-'));
  cleanUpOnSignal(root);
  // A private ATTEST_HOME keeps `project init` out of the user's global project registry.
  const env = { ...process.env, NODE_NO_WARNINGS: '1', ATTEST_HOME: join(root, 'home') };

  try {
    const mainProject = { cwd: join(root, 'main'), env };
    const oneProject = { cwd: join(root, 'one'), env };
    await createProject(mainProject, cases);
    await createProject(oneProject, 1);

    const help = await measure(
      runs,
      async () => (await runCliOk(['--help'], { cwd: root, env })).ms,
    );

    const oneCase = await measure(
      runs,
      async () => (await timeEval(oneProject, 1, values.concurrency)).ms,
    );

    let resolvedConcurrency: number | undefined;

    const evalStats = await measure(runs, async () => {
      const timed = await timeEval(mainProject, cases, values.concurrency);
      resolvedConcurrency = timed.concurrency;

      return timed.ms;
    });

    const perCase = (ms: number) => Math.round((ms / cases) * 100) / 100;

    const report = {
      schema: 'attest.bench-eval',
      node: spawnSync('node', ['--version'], { encoding: 'utf8' }).stdout.trim(),
      platform: `${process.platform}-${process.arch}`,
      cases,
      runs,
      metrics: METRICS.length,
      agent: AGENT_ARGV[0],
      // `concurrency` is what the CLI resolved; `concurrency_source` says whether the flag set it.
      concurrency: resolvedConcurrency,
      concurrency_source: values.concurrency === undefined ? 'default' : 'flag',
      startup: { help, one_case: oneCase },
      eval: {
        ...evalStats,
        ms_per_case_min: perCase(evalStats.min_ms),
        ms_per_case_median: perCase(evalStats.median_ms),
      },
    };

    process.stdout.write(`${JSON.stringify(report)}\n`);

    const row = (name: string, s: Stats) =>
      `${name.padEnd(22)}${String(s.min_ms).padStart(9)}${String(s.median_ms).padStart(11)}\n`;

    process.stderr.write(
      `attest eval bench: ${cases} cases, ${runs} runs, concurrency ${String(report.concurrency)} (${report.concurrency_source})\n` +
        `${'measure'.padEnd(22)}${'min ms'.padStart(9)}${'median ms'.padStart(11)}\n` +
        row('--help', help) +
        row('eval, 1 case', oneCase) +
        row(`eval, ${cases} cases`, evalStats) +
        `ms per case: min ${report.eval.ms_per_case_min}, median ${report.eval.ms_per_case_median}\n`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

await main();
