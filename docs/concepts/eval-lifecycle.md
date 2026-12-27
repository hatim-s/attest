# Evaluation lifecycle

What `attest eval run` does, in order. The [run guide](../cli/eval-runs.md) has the options.

1. **Select.** Attest reads the project, takes the tests you named, expands their direct cases and dataset
   rows, and applies the filters and the sample.
2. **Freeze.** It resolves every agent, metric and dataset, applies defaults and overrides, and stores this
   snapshot with a hash. Later edits to your files do not change the run. A missing reference, a duplicate
   case id or an invalid file stops the command here, and nothing is recorded.
3. **Call the agent.** Each case, or each story turn, becomes one
   [`attest.agent-invocation`](../specs/agent-contract.md). The transport translates it for your agent.
4. **Grade.** Every metric of the test runs on the output, unless the agent gave none.
   [Assertions](../specs/metric-contract.md#assertions-kind-assertion) run in the Attest process. Judges, commands and
   HTTP metrics run outside it.
5. **Save.** Each case goes to `.attest/runs.db` when it finishes, with its input, output, attempts, trace,
   scores and errors. Secrets that Attest knows are replaced first.
6. **Finish.** Attest evaluates the [pass gates](../cli/eval-runs.md#pass-gates), compares with a baseline if
   you asked for one, writes the JUnit file and prints the result.

Cases run at the same time, 4 by default, and finish in any order. Reports keep the order of the test.

## Reuse of judge answers

Attest stores each successful judge answer in `.attest/runs.db`. When a later case, in this run or in another
one, sends exactly the same request to the same model, Attest uses the stored answer and does not call the
provider. So a second run with the same outputs costs nothing and gets the same scores. Each case still applies
its own threshold. A failed call is not stored.

## Lifecycle hooks and worker directories

Hooks are commands that Attest runs around a run and around each case. Worker directories give cases that run
at the same time separate folders that stay for the whole run. Use them to collect files that an agent
writes. They are not a sandbox. If you only need an empty folder per attempt, use
[`--fresh-cwd`](../cli/agents.md#where-a-command-runs) instead.

Add both to `defaults` in `attest.project.json`:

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
        "after_case": {
          "argv": ["node", "./scripts/hooks.mjs", "after-case"],
          "timeout_ms": 30000
        }
      }
    }
  }
}
```

This `scripts/hooks.mjs` creates the folders, and after each case moves what the agent wrote to
`eval-artifacts/` and empties the folder:

```js
import { cp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

const { ATTEST_PROJECT_ROOT: root, ATTEST_RUN_ID: runId } = process.env;

if (process.argv[2] === 'before-run') {
  for (let worker = 0; worker < 4; worker += 1) {
    await mkdir(join(root, '.attest/workers', runId, `worker-${worker}`), { recursive: true });
  }
}

if (process.argv[2] === 'after-case') {
  const { ATTEST_WORKER_DIRECTORY: worker, ATTEST_TEST_ID, ATTEST_CASE_ID } = process.env;
  if (!worker) throw new Error('This hook needs defaults.eval.workers.');
  await cp(worker, join(root, 'eval-artifacts', runId, ATTEST_TEST_ID, ATTEST_CASE_ID), {
    recursive: true,
  });
  await rm(worker, { recursive: true, force: true });
  await mkdir(worker, { recursive: true });
}
```

Worker directories need an agent that Attest starts once per case (`--argv-json` or `--native-command`).
Hooks work with every agent. The worker count is the
concurrency of the run, so a different `--concurrency` is refused.

| Hook               | Runs                                           | Extra variables                           |
| ------------------ | ---------------------------------------------- | ----------------------------------------- |
| `before_run`       | Before the first case.                         |                                           |
| `before_case`      | Before the agent starts.                       | case variables                            |
| `after_agent`      | After the agent, before the metrics.           | case variables, `ATTEST_CASE_OUTCOME`     |
| `after_evaluation` | After the metrics.                             | case variables, `ATTEST_CASE_OUTCOME`     |
| `after_case`       | At the end of every case, also after an error. | case variables, `ATTEST_CASE_OUTCOME`     |
| `after_run`        | At the end, also when the run was cancelled.   | `ATTEST_RUN_STATUS`, `ATTEST_RUN_SUMMARY` |

Every hook gets `ATTEST_PROJECT_ROOT` and `ATTEST_RUN_ID`. The case variables are `ATTEST_TEST_ID`,
`ATTEST_CASE_ID`, `ATTEST_WORKER_INDEX`, and `ATTEST_WORKER_DIRECTORY` when you use workers.

No shell runs. Paths in `argv` start at the project root. Case hooks run in the worker directory, or in the
project root without one. A hook that fails, or runs longer than its `timeout_ms`, makes the case or the run
an error, with the hook's name and stderr. With workers, `after_case` ends before the worker takes its next
case.

## Command metrics in a sandbox

Set `metric_sandbox` to run command metrics in a remote [Vercel Sandbox](https://vercel.com/docs/vercel-sandbox)
instead of on your machine:

```json
{ "defaults": { "eval": { "metric_sandbox": { "kind": "vercel" } } } }
```

- Each case with a command metric gets one sandbox. `image` sets another image than
  `vercel/sandbox/universal`. The
  [credentials](https://github.com/hatim-s/attest/blob/main/docs/ENV.md#vercel-sandbox-credentials) are the
  same as for agents.
- Attest copies each file that the metric's `argv` names, but not the files that it imports. Bundle them into
  the script, or build an image that has them.
- The command gets the request on stdin, and only the variables in the metric's `env`. The request is also in
  `attest/metric-request.json`, and the artifacts are in `attest/artifacts/`.
- The scripts together, and the request with its artifacts, must each fit in 1 MiB.

Judge and HTTP metrics do not change.
