# Evaluation lifecycle

`attest eval run` turns mutable authored resources into an immutable local execution
record. Selection, resolution, invocation, scoring, persistence, and rendering have
separate contracts so both humans and coding agents can diagnose a failure precisely.

## 1. Select tests and cases

Run named tests or explicitly select all tests:

```bash
attest eval run smoke --output json
attest eval run --all --output json
```

In non-interactive mode, omitting both test ids and `--all` returns
`cli_missing_input`. `--case <case-id>` selects exact cases, while repeated
`--tag <tag>` values require all named tags. `--concurrency`, `--timeout`, and
`--baseline` override execution, deadline, and diff settings for this run.

## 2. Resolve an immutable snapshot

Attest discovers and validates `attest.project`, then resolves each selected
`attest.test` through its agent, dataset, and metric references. It expands direct
cases and attached dataset rows, applies defaults and case overrides, and captures the
effective command plus resource content hashes.

Resolution finishes before execution. Missing references, invalid resources, duplicate
case ids, or integrity mismatches fail without creating a partial run. The
[resource model](./resource-model.md) describes the authored graph.

## 3. Invoke the agent

Every transport normalizes one case to an `attest.agent-invocation` request and response at
the runner boundary. Native processes exchange one JSON document over stdin/stdout;
HTTP, polling, streaming, managed-process, and WebSocket adapters map their wire formats
to the same envelope.

The persisted attempt includes the normalized request, bounded and redacted transport
evidence, timing, and extraction decision. See the
[agent protocol](../specs/agent-contract.md) and the integration guides for
[native](../integrations/native.md), [HTTP](../integrations/curl-and-http.md),
[managed processes](../integrations/cli-processes.md),
[polling and streams](../integrations/polling-and-streams.md),
[callbacks](../integrations/callbacks.md), and
[WebSockets](../integrations/websockets.md).

## 4. Evaluate metrics

Assertions score normalized output or trace data directly. Judge metrics call their
configured model. Executable metrics exchange the `attest.metric-evaluation` request and
result envelope; HTTP metrics map an equivalent request and result. Thresholds,
per-case overrides, and the test pass gate determine case and run outcomes.

Concurrent identical judge requests share one provider call when they use the same cache, client, cancellation signal, and timeout. Evidence marks the originating call as `miss` and concurrent reuse as `coalesced`; later durable cache reads remain `hit`. Each case applies its own threshold. Calls without a cache remain independent.

Metric failure and metric infrastructure failure are distinct. A completed evaluation
that fails its quality gate exits `1`; an invocation or metric infrastructure failure
exits `4`. See the [metric protocol](../specs/metric-contract.md) and
[metric guide](../cli/metrics.md).

Executable metrics receive the agent's artifacts. A command metric finds them as files under the
request's `artifact_dir`, a temporary directory removed when the metric finishes. To run command
metrics in a sandbox instead of on your machine, set `metric_sandbox` in the eval defaults:

```json
{
  "defaults": {
    "eval": {
      "metric_sandbox": { "kind": "vercel" }
    }
  }
}
```

A case with at least one exec metric then gets one Vercel sandbox, booted from `image` when you
set one and from `vercel/sandbox/universal` otherwise; other cases get none. Credentials are the
ones listed in [ENV](https://github.com/hatim-s/attest/blob/main/docs/ENV.md). The command runs from the workspace root with the request on
stdin. The request is written to `attest/metric-request.json` and the artifacts under
`attest/artifacts/`.

Attest copies each argv entry that names a file in the project, resolved from the metric's `cwd`,
into the workspace at the path the argv uses. `["node", "score.mjs"]` finds `score.mjs`; files that
script imports are not copied, so bundle helpers into it or bake them into the image. The metric's
`cwd` and the host environment stay behind; only the variables in its `env` are forwarded. The
seeded scripts together, and the request file with every artifact inline, must each fit in 1 MiB,
the sandbox's file limit. HTTP
and judge metrics are unaffected.

## 5. Persist the run

Attest writes the immutable eval run to `.attest/runs.db`, including selected case ids,
resource hashes, attempts, metric results, Git metadata when available, timestamps, and
the effective command. Authoring does not create this database. `attest agent test` creates it only with
`--record`; `attest eval run` creates it when recording evaluation results.

Subsequent read surfaces consume the persisted record:

```bash
attest show run latest --output json
attest show case <case-id> --output json
attest diff <baseline-run-id> latest --output json
attest report <run-id>
attest web        # this project
attest web --all  # every registered project
```

The [run-bundle specification](../specs/run-bundle.md) defines the portable evidence
format. The [evaluation-run guide](../cli/eval-runs.md) covers selection, cancellation,
diffing, and reports.

## 6. Consume output

With `--output json`, stdout holds one
[`attest.cli-result`](../reference/schemas.md#attestcli-result) after the run ends.

Use `--output jsonl` for live machine events:

```bash
attest eval run smoke --output jsonl
```

Each line is one `attest.cli-event` document containing `sequence`, `time`, `event`,
and `data`. Orchestration event ordering is deterministic. Case-completion events retain
actual completion order and carry their configured case index. The final line has
`event: "result"` and wraps the terminal CLI result.

Human `--watch` output is a live renderer and cannot be combined with structured output.
Automation should validate the schemas listed in the
[schema reference](../reference/schemas.md), not scrape prose.

## Cancellation and exit status

Cancel a known run with `attest eval cancel <run-id>`. A signal-cancelled process exits
`130`. [Exit codes](../reference/exit-codes.md) lists every process status. The structured
error code is more precise than the exit status, so decide on retries with the
[error catalog](../reference/errors.md).

## Lifecycle hooks and worker directories

Projects can divide a run into stable local working directories and run argv-only commands around
the run and each case. These directories coordinate files between an agent and hooks. They are not
security sandboxes.

```json
{
  "defaults": {
    "eval": {
      "workers": {
        "count": 4,
        "directory": ".attest/workers/{run_id}/worker-{worker_index}"
      },
      "hooks": {
        "before_run": { "argv": ["node", "./scripts/hooks.mjs", "before-run"] },
        "before_case": { "argv": ["node", "./scripts/hooks.mjs", "before-case"] },
        "after_case": {
          "argv": ["node", "./scripts/hooks.mjs", "after-case"],
          "timeout_ms": 30000
        },
        "after_run": { "argv": ["node", "./scripts/hooks.mjs", "after-run"] }
      }
    }
  }
}
```

Attest splits the configured case order into four balanced contiguous batches. The four workers run
concurrently, while each worker runs its cases one at a time. `after_case` finishes before that
worker receives its next case, so the hook can move files such as `X` and `Y` to a
result directory and then clear the worker directory.
An explicit worker count is the run concurrency and takes precedence over project and test
concurrency defaults. A conflicting `--concurrency` value is rejected.

Save this as `scripts/hooks.mjs`. It creates all four folders before execution, then collects `X` and
`Y` after each case and clears that worker folder:

```js
import { mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

if (process.argv[2] === 'before-run') {
  for (let worker = 0; worker < 4; worker += 1) {
    await mkdir(
      join(
        process.env.ATTEST_PROJECT_ROOT,
        '.attest/workers',
        process.env.ATTEST_RUN_ID,
        `worker-${worker}`,
      ),
      { recursive: true },
    );
  }
}

if (process.argv[2] === 'after-case') {
  const worker = process.env.ATTEST_WORKER_DIRECTORY;
  if (!worker) throw new Error('This cleanup hook requires defaults.eval.workers.');
  const output = join(
    process.env.ATTEST_PROJECT_ROOT,
    'eval-artifacts',
    process.env.ATTEST_RUN_ID,
    process.env.ATTEST_TEST_ID,
    process.env.ATTEST_CASE_ID,
  );
  await mkdir(output, { recursive: true });
  for (const name of ['X', 'Y']) {
    await rename(join(worker, name), join(output, name));
  }
  await rm(worker, { recursive: true, force: true });
  await mkdir(worker, { recursive: true });
}
```

Hook commands do not use a shell. Relative executable paths resolve from the project root. Case
hooks run in their worker directory when workers are configured, or the project root otherwise.
Every hook receives `ATTEST_PROJECT_ROOT` and
`ATTEST_RUN_ID`. Case hooks also receive `ATTEST_WORKER_INDEX`, `ATTEST_TEST_ID`, and
`ATTEST_CASE_ID`. `ATTEST_WORKER_DIRECTORY` is present only when explicit workers are configured;
file cleanup hooks should require it before changing files. Completion hooks receive `ATTEST_CASE_OUTCOME` or
`ATTEST_RUN_STATUS` and `ATTEST_RUN_SUMMARY`. Hook spawn, timeout and nonzero exit are failures.
Attest warns when process cleanup cannot be confirmed. Attest still invokes
`after_case` after a case failure. The run deadline and first Ctrl+C stop
`before_run`. Attest runs `after_run` during cleanup, before finalization,
using the hook's own timeout. A second Ctrl+C stops it along with other
processes owned by the run. A nonzero hook exit includes the hook name,
exit code and the latest redacted stderr. Run hook failures appear in `show run`.
Runs without `defaults.eval.workers` retain the existing per-attempt temporary-directory behavior.
Worker directories currently require `native_cli` agents. Lifecycle hooks without workers remain
available to other transports.

## Runtime hooks and case environments

The runtime SDK accepts an ordered `hooks` array on `executeResolvedEvalPlan`. Each callback is awaited. Hooks within one stage run in registration order; separate cases can run concurrently. Callback code is trusted application code and must honor its `signal` for cancellation. Hooks can read and modify agent evidence before evaluation; later hooks observe those changes. Cleanup hooks still run after a failure and receive the aborted signal when the run was cancelled.

| Stage              | Context and timing                                                                                      |
| ------------------ | ------------------------------------------------------------------------------------------------------- |
| `before_run`       | Immutable run metadata, run state, and cancellation signal, after run creation.                         |
| `before_case`      | Resolved case, worker index, case state, and prepared environment, before agent execution.              |
| `after_agent`      | Agent execution evidence, before metric evaluation.                                                     |
| `after_evaluation` | Execution and metric results, before case persistence.                                                  |
| `after_case`       | Result or error, before environment disposal and persistence. All registered final hooks are attempted. |
| `after_run`        | Proposed status and summary after runner cleanup. A failed hook can make the terminal status failed.    |

An `EvalCaseRunner` calls `context.afterAgent(execution)` and
`context.afterEvaluation(execution, metrics)` at those boundaries. Its fourth `executeCase`
argument contains `workerIndex`, the optional environment, and those stage callbacks. Wrap a
callback failure in `EvalCaseStageError` to retain the execution and metrics produced so far. The
CLI's built-in runner does this. Project JSON also accepts `after_agent` and `after_evaluation` argv
hooks with the same timeout and environment rules as existing case hooks. Project command hooks
execute on the host in the worker directory.

Install the optional `just-bash` package with `npm install just-bash` before using `justBashIsolation`.

```ts
import * as Effect from 'effect/Effect';
import { justBashIsolation } from '@attest/executor';
import { EvalCaseStageError, executeResolvedEvalPlan, type EvalCaseRunner } from '@attest/runtime';

const runner: EvalCaseRunner = {
  executeCase: async (_runId, resolvedCase, signal, context) => {
    const { environment } = context;
    // Give the coding agent environment.exec/readFile/writeFile as its tools.
    const execution = await runCodingAgent(resolvedCase, environment, signal);
    try {
      await context.afterAgent?.(execution);
    } catch (error) {
      throw new EvalCaseStageError('after_agent', execution, [], error);
    }
    const metrics = await evaluateCase(execution, environment, signal);
    try {
      await context.afterEvaluation?.(execution, metrics);
    } catch (error) {
      throw new EvalCaseStageError('after_evaluation', execution, metrics, error);
    }
    return { execution, metrics };
  },
};

await executeResolvedEvalPlan(plan, runner, persistence, {
  isolation: justBashIsolation({ files: { 'input.txt': 'seed' } }),
  hooks: [
    {
      before_case: async ({ environment }) => {
        await Effect.runPromise(environment!.exec('mkdir -p output'));
      },
      after_agent: async ({ environment }) => {
        const check = await Effect.runPromise(environment!.exec('test -f output/result.txt'));
        if (check.exitCode !== 0) throw new Error('Agent did not write output/result.txt');
      },
    },
  ],
});
```

The factory creates a fresh environment per case. Hooks, agent tools, and evaluators share it until `after_case` finishes. Before final case hooks, environments enter a bounded finalization phase with `finalizationTimeoutMs`, defaulting to the configured command timeout or 60 seconds, so hooks can inspect partial files after cancellation. If a remote command failed without confirmed completion, its environment is stopped and cannot be reused. Disposal drains owned operations; a cleanup failure fails the run and retains cancellation ownership. A setup failure still runs final case hooks with an absent environment. Use the per-case `caseState` map for hook data. The run-level `state` map is shared, so callers must coordinate concurrent writes.

`justBashIsolation` uses the portable just-bash browser build on both Node and Bun. This avoids Node-specific global monkey-patches and uses an in-memory filesystem, no host filesystem mount, no network configuration, and no custom host commands. Shell calls within one case are serialized. It supports built-in shell commands, not arbitrary host executables such as Node or Git. Default limits are 60 seconds per command, 1 MiB output, and 16 MiB filesystem storage. This is a virtual shell, not a VM boundary for arbitrary untrusted JavaScript.

For coding agents that need real executables, pass `vercelSandboxIsolation({ files, env })`. It creates one Vercel VM per case and retains it through evaluation. Both providers use workspace-relative paths for file methods and initial file maps. Shell commands run in their workspace. Existing `native_cli` resources with `sandbox.kind: "vercel"` continue to run each invocation in a VM with explicit uploads and artifact export. The SDK factory supports environment-aware agent tools and evaluators; the native CLI transport retains its invocation-scoped sandbox lifetime.

Concurrent scheduling honors both the global limit and each test's limit without blocking unrelated tests behind a capped test. Explicit workers retain their balanced, contiguous batches and stable indexes. Queued cases cancelled before admission are recorded as cancelled without invoking agent or case hooks. Completed tasks enter one ordered, bounded queue, and persistence remains serial.

Lifecycle failures give the case an error verdict while preserving its agent outcome. Stage failures retain any agent attempts and metrics already produced. In a story, the turn that a hook broke is stored like the turns before it, with `ended_by: "hook_error"`. Their aggregated diagnostics are stored with the case. A failure to persist a case is a durability failure even if the caller also cancels; the run fails and retains cancellation ownership.
