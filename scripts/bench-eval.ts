/**
 * End-to-end wall-clock benchmark for `attest eval run`.
 *
 * Builds a throwaway project in a temp dir with one `/bin/echo` agent and three
 * assertion metrics, then times the built CLI. Prints one JSON object on stdout
 * and a short table on stderr. Run `bun run build` first.
 *
 * Usage: bun scripts/bench-eval.ts [--cases 200] [--runs 3] [--concurrency <n>]
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const CLI = resolve(import.meta.dirname, '../packages/cli/dist/cli.js');

const TEST_ID = 'bench';

// The CLI caps a whole run at 60s by default; large case counts need more.
const RUN_TIMEOUT = '30m';

const AGENT_OUTPUT = 'ok';

// The cheapest valid native agent: one exec, no interpreter, fixed response.
const AGENT_ARGV = [
  '/bin/echo',
  JSON.stringify({ protocol: 'attest.agent-invocation', output: AGENT_OUTPUT }),
];

const METRICS: ReadonlyArray<readonly string[]> = [
  ['exact', '--preset', 'output-equals', '--value', JSON.stringify(AGENT_OUTPUT)],
  ['contains', '--preset', 'output-contains', '--value', JSON.stringify(AGENT_OUTPUT.slice(0, 1))],
  ['pattern', '--pattern', `^${AGENT_OUTPUT}$`],
];

type Stats = { readonly min_ms: number; readonly median_ms: number; readonly samples_ms: number[] };

type CliRun = {
  readonly ms: number;
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
};

/** Runs the CLI with node and returns its wall-clock milliseconds and output. */
function runCli(args: readonly string[], cwd: string): CliRun {
  const start = performance.now();

  const result = spawnSync('node', [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, NODE_NO_WARNINGS: '1' },
    maxBuffer: 256 * 1024 * 1024,
  });

  return {
    ms: performance.now() - start,
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

/** Runs the CLI and throws with its output on a non-zero exit. */
function runCliOk(args: readonly string[], cwd: string): CliRun {
  const run = runCli(args, cwd);

  if (run.status !== 0)
    throw new Error(`attest ${args.join(' ')} exited ${run.status}\n${run.stderr}${run.stdout}`);

  return run;
}

/** Creates a project with the bench agent, metrics and `cases` cases in `dir`. */
function createProject(dir: string, cases: number): void {
  mkdirSync(dir, { recursive: true });
  const json = ['--output', 'json'];
  runCliOk(['project', 'init', '.', '--name', 'bench', '--non-interactive', ...json], dir);
  runCliOk(
    [
      'agent',
      'add',
      'echo',
      '--argv-json',
      JSON.stringify(AGENT_ARGV),
      '--timeout',
      '10s',
      ...json,
    ],
    dir,
  );

  for (const [id, ...flags] of METRICS) runCliOk(['metric', 'add', id!, ...flags, ...json], dir);
  const metricFlags = METRICS.flatMap(([id]) => ['--metric', id!]);
  runCliOk(['test', 'add', TEST_ID, '--agent', 'echo', ...metricFlags, ...json], dir);

  const lines = Array.from({ length: cases }, (_, i) =>
    JSON.stringify({ id: `case-${i}`, input: `question ${i}`, expected: AGENT_OUTPUT }),
  );

  writeFileSync(join(dir, 'cases.jsonl'), `${lines.join('\n')}\n`);
  runCliOk(['test', 'case', 'import', TEST_ID, './cases.jsonl', ...json], dir);
}

/** The fields of an `attest.cli-event` line that the benchmark reads. */
type EvalEvent = {
  readonly event?: string;
  readonly data?: {
    readonly concurrency?: number;
    readonly verdict?: string;
    readonly result?: { readonly result?: { readonly summary?: CaseSummary } };
  };
};

type CaseSummary = { readonly total_cases?: number; readonly passed_cases?: number };

type TimedEval = { readonly ms: number; readonly concurrency: number | undefined };

/**
 * Runs one eval with JSONL output against a fresh run database. Returns the wall-clock time and
 * the concurrency the CLI resolved; throws with every non-passing event if any case did not pass.
 */
function timeEval(dir: string, cases: number, concurrency: string | undefined): TimedEval {
  rmSync(join(dir, '.attest'), { recursive: true, force: true });
  const extra = concurrency === undefined ? [] : ['--concurrency', concurrency];

  const run = runCli(
    ['eval', 'run', TEST_ID, '--timeout', RUN_TIMEOUT, '--output', 'jsonl', ...extra],
    dir,
  );

  // SAFETY: every field of EvalEvent is optional and each read below is checked, so a line
  // without these fields only fails the pass check instead of being misread.
  const events = run.stdout
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as EvalEvent);

  const started = events.find((e) => e.event === 'run_started')?.data;
  const summary = events.find((e) => e.event === 'result')?.data?.result?.result?.summary;

  if (run.status !== 0 || summary?.total_cases !== cases || summary.passed_cases !== cases) {
    // Keep failures readable at 1000 cases: drop case starts and passing completions.
    const notable = events.filter(
      (e) =>
        e.event !== 'case_started' && !(e.event === 'case_completed' && e.data?.verdict === 'pass'),
    );

    throw new Error(
      `eval exited ${run.status} with ${cases} cases\n${run.stderr}${notable.map((e) => JSON.stringify(e)).join('\n')}`,
    );
  }

  return { ms: run.ms, concurrency: started?.concurrency };
}

/** Repeats `fn` `runs` times and returns min, median and every sample. */
function measure(runs: number, fn: () => number): Stats {
  const samples = Array.from({ length: runs }, fn).map((ms) => Math.round(ms));
  const sorted = [...samples].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);

  const median =
    sorted.length % 2 === 1 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);

  return { min_ms: sorted[0]!, median_ms: median, samples_ms: samples };
}

/** Parses flags, runs the benchmark, prints JSON to stdout and a table to stderr. */
function main(): void {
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

  try {
    const mainDir = join(root, 'main');
    const oneDir = join(root, 'one');
    createProject(mainDir, cases);
    createProject(oneDir, 1);
    const help = measure(runs, () => runCliOk(['--help'], root).ms);
    const oneCase = measure(runs, () => timeEval(oneDir, 1, values.concurrency).ms);
    let resolvedConcurrency: number | undefined;

    const evalStats = measure(runs, () => {
      const timed = timeEval(mainDir, cases, values.concurrency);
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

main();
